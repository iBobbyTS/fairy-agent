import type {DeviceConfig, WorkerEnv} from './types.ts';

export type Directory = Map<string, string>;
const algorithm = {name: 'ECDSA', namedCurve: 'P-256'};
const signature = {name: 'ECDSA', hash: 'SHA-256'};
const encoder = new TextEncoder();

// Private destinations are operator-configured, never supplied by the browser.
export function directDirectory(env: WorkerEnv, devices: DeviceConfig[], portal: URL): Directory {
  const directory: Directory = new Map();
  if (!env.FAIRY_DIRECT_ORIGINS || portal.origin !== 'https://' + env.APP_HOST || env.PORTAL_LOCAL_PREVIEW) return directory;
  const config = JSON.parse(env.FAIRY_DIRECT_ORIGINS);
  for (const device of devices) {
    const base = 'code:' + device.id;
    const targets = [base, base + ':lan', base + ':vpn'].filter(key => Object.hasOwn(config, key));
    if (targets.includes(base) && targets.length > 1) throw Error('Ambiguous private device routes');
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
    signer: () => Promise<{subject: string; key: JsonWebKey} | undefined>) {
  const issuer = new URL(request.url).origin;
  const deny = () => Response.json({error:'direct_denied'}, {status:403, headers:{'cache-control':'no-store'}});
  if (request.method !== 'POST' || request.headers.get('origin') !== issuer ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
      Number(request.headers.get('content-length')) > 1024) return deny();
  try {
    const body = await request.text();
    if (body.length > 1024) return deny();
    const {target, nonce} = JSON.parse(body);
    const destination = directory.get(target);
    if (!destination || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return deny();
    const identity = await signer();
    if (!identity?.subject) return deny();
    const key = await crypto.subtle.importKey('jwk', identity.key, algorithm, false, ['sign']);
    const payload = encode(encoder.encode(JSON.stringify({
      issuer, destination, target, subject:identity.subject, nonce, expires:Date.now()+30_000,
    })));
    const signed = await crypto.subtle.sign(signature, key, encoder.encode(payload));
    return Response.json({ticket:payload+'.'+encode(new Uint8Array(signed))}, {headers:{'cache-control':'no-store'}});
  } catch { return deny(); }
}

// Each listener pins its own issuer, audience and public key. Consume the nonce
// synchronously after signature verification, including for concurrent redemptions.
export async function ticketVerifier(publicKey: JsonWebKey, issuer: string, destination: string, target: string) {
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
    async redeem(ticket: string): Promise<string | undefined> {
      try {
        if (typeof ticket !== 'string' || ticket.length > 2048 || !/^[\w-]+\.[\w-]+$/.test(ticket)) return;
        const [payload, proof] = ticket.split('.');
        if (!await crypto.subtle.verify(signature, key, decode(proof), encoder.encode(payload))) return;
        const data = JSON.parse(new TextDecoder().decode(decode(payload)));
        const now = Date.now();
        if (data.issuer !== issuer || data.destination !== destination || data.target !== target ||
            typeof data.subject !== 'string' || !data.subject || !Number.isSafeInteger(data.expires) ||
            data.expires <= now || data.expires > now + 35_000 || (challenges.get(data.nonce) ?? 0) <= now) return;
        challenges.delete(data.nonce);
        return data.subject;
      } catch { return; }
    },
  };
}
