import type {DeviceConfig, WorkerEnv} from './types.ts';
import {isJsonContentType} from './content-type.ts';

export type Directory = Map<string, string>;
const algorithm = {name: 'ECDSA', namedCurve: 'P-256'};
const signature = {name: 'ECDSA', hash: 'SHA-256'};
const encoder = new TextEncoder();
const privateTarget = /^(?:nas|code:[a-z0-9-]+):(?:lan|vpn)$/;

// Private destinations are operator-configured, never supplied by the browser.
export function directDirectory(env: WorkerEnv, devices: DeviceConfig[], portal: URL): Directory {
  const directory: Directory = new Map();
  if (!env.FAIRY_DIRECT_ORIGINS || portal.origin !== 'https://' + env.APP_HOST || env.PORTAL_LOCAL_PREVIEW) return directory;
  const config = JSON.parse(env.FAIRY_DIRECT_ORIGINS);
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some(target => !privateTarget.test(target))) {
    throw Error('Invalid private route configuration');
  }
  for (const base of ['nas', ...devices.map(device => 'code:' + device.id)]) {
    const targets = [base + ':lan', base + ':vpn'].filter(key => Object.hasOwn(config, key));
    for (const target of targets) {
      const origin = config[target];
      const url = new URL(origin);
      if (url.origin !== origin || url.protocol !== 'https:' || !/^[a-z0-9.-]+$/.test(url.hostname) ||
          [env.APP_HOST, env.DSH_DEVICE_HOST, env.DSH_FORWARD_HOST].includes(url.hostname) ||
          [...directory.values()].some(value => new URL(value).hostname === url.hostname)) {
        throw Error('Invalid private device origin');
      }
      directory.set(target, origin);
    }
  }
  return directory;
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

export async function issueTicket(request: Request, directory: Directory,
    signer: (target: string) => Promise<{subject: string; key: JsonWebKey; sealed?: string} | undefined>) {
  const issuer = new URL(request.url).origin;
  const deny = () => Response.json({error:'direct_denied'}, {status:403, headers:{'cache-control':'no-store'}});
  if (request.method !== 'POST' || request.headers.get('origin') !== issuer ||
      !isJsonContentType(request.headers.get('content-type')) ||
      Number(request.headers.get('content-length')) > 1024) return deny();
  try {
    const body = await request.text();
    if (body.length > 1024) return deny();
    const {target, nonce} = JSON.parse(body);
    if (typeof target !== 'string' || !privateTarget.test(target)) return deny();
    const destination = directory.get(target);
    if (!destination || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return deny();
    const identity = await signer(target);
    if (!identity?.subject || (target.startsWith('nas:') && !identity.sealed)) return deny();
    const key = await crypto.subtle.importKey('jwk', identity.key, algorithm, false, ['sign']);
    const payload = encode(encoder.encode(JSON.stringify({
      issuer, destination, target, subject:identity.subject, nonce, expires:Date.now()+30_000,
      sealed: identity.sealed,
    })));
    const signed = await crypto.subtle.sign(signature, key, encoder.encode(payload));
    return Response.json({ticket:payload+'.'+encode(new Uint8Array(signed))}, {headers:{'cache-control':'no-store'}});
  } catch { return deny(); }
}

// Each listener pins its own issuer, audience and public key. Consume the nonce
// synchronously after signature verification, including for concurrent redemptions.
export async function ticketVerifier(publicKey: JsonWebKey, issuer: string, destination: string, target: string,
    open?: (sealed: string) => Promise<string>) {
  if (!privateTarget.test(target)) throw Error('Invalid private target');
  const key = await crypto.subtle.importKey('jwk', publicKey, algorithm, false, ['verify']);
  const challenges = new Map<string, number>();
  return {
    challenge() {
      const now = Date.now();
      for (const [nonce, expiry] of challenges) if (expiry <= now) challenges.delete(nonce);
      if (challenges.size >= 512) return null;
      const nonce = encode(crypto.getRandomValues(new Uint8Array(32)));
      challenges.set(nonce, now + 30_000);
      return nonce;
    },
    async redeem(ticket: string): Promise<string | {subject: string; assertion: string} | undefined> {
      try {
        if (typeof ticket !== 'string' || ticket.length > (open ? 24576 : 2048) || !/^[\w-]+\.[\w-]+$/.test(ticket)) return;
        const [payload, proof] = ticket.split('.');
        if (!await crypto.subtle.verify(signature, key, decode(proof), encoder.encode(payload))) return;
        const data = JSON.parse(new TextDecoder().decode(decode(payload)));
        const now = Date.now();
        if (data.issuer !== issuer || data.destination !== destination || data.target !== target ||
            typeof data.subject !== 'string' || !data.subject || !Number.isSafeInteger(data.expires) ||
            data.expires <= now || data.expires > now + 35_000 || (challenges.get(data.nonce) ?? 0) <= now) return;
        challenges.delete(data.nonce);
        return open ? {subject:data.subject, assertion:await open(data.sealed)} : data.subject;
      } catch { return; }
    },
  };
}
