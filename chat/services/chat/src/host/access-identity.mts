import { constants, createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

export interface AccessIdentity {
  issuer: string;
  subject: string;
}

interface AccessIdentityOptions {
  issuer: string;
  audience: string;
  fetch?: typeof globalThis.fetch;
}

const maxAssertionBytes = 16 * 1024;
const maxKeySetBytes = 128 * 1024;
const keySetTtlMs = 5 * 60_000;
const missingKeyRetryMs = 30_000;
const failureRetryMs = 5_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\u0000-\u001F\u007F-\u009F]/u.test(value);
}

function base64url(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return;
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') === value) return decoded;
}

function json(bytes: Buffer): unknown {
  return JSON.parse(utf8.decode(bytes));
}

function validTimes(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const numericDate = (time: unknown): time is number =>
    typeof time === 'number' && Number.isSafeInteger(time) && time >= 0;
  const { exp, nbf, iat } = claims;
  return numericDate(exp) && exp > now &&
    (nbf === undefined || (numericDate(nbf) && nbf <= now)) &&
    (iat === undefined || (numericDate(iat) && iat <= now));
}

async function readKeySet(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxKeySetBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Invalid Access key response.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxKeySetBytes) throw new Error('Access key response is too large.');
      chunks.push(part.value);
    }
    return json(Buffer.concat(chunks, bytes));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseKeys(value: unknown) {
  if (!object(value) || !Array.isArray(value.keys) || value.keys.length > 32) {
    throw new Error('Invalid Access key set.');
  }
  const keys = new Map<string, KeyObject>();
  for (const jwk of value.keys) {
    if (!object(jwk) || jwk.kty !== 'RSA' || !identifier(jwk.kid) ||
      (jwk.alg !== undefined && jwk.alg !== 'RS256') || (jwk.use !== undefined && jwk.use !== 'sig')) continue;
    if (jwk.key_ops !== undefined &&
      (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== 'verify')) continue;
    const modulus = base64url(jwk.n);
    const exponent = base64url(jwk.e);
    if (!modulus || modulus.length < 256 || modulus.length > 512 || !modulus[0] ||
      !exponent || exponent.length < 1 || exponent.length > 4 || !exponent[0]) continue;
    const publicExponent = exponent.readUIntBE(0, exponent.length);
    if (publicExponent < 3 || publicExponent % 2 === 0) continue;
    if (keys.has(jwk.kid)) throw new Error('Ambiguous Access signing key ID.');
    const key = createPublicKey({
      key: { kty: 'RSA', n: modulus.toString('base64url'), e: exponent.toString('base64url') }, format: 'jwk',
    });
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048) keys.set(jwk.kid, key);
  }
  if (!keys.size) throw new Error('No usable Access signing keys.');
  return keys;
}

export function createAccessIdentity(options: AccessIdentityOptions) {
  const url = new URL(options.issuer);
  const issuer = url.origin;
  const { audience, fetch: fetchKeys = globalThis.fetch } = options;
  if (url.protocol !== 'https:' || (options.issuer !== issuer && options.issuer !== issuer + '/') || !identifier(audience)) {
    throw new Error('Configure an HTTPS Access issuer origin and application audience.');
  }
  const keyUrl = new URL('/cdn-cgi/access/certs', issuer);
  let cache: { keys: Map<string, KeyObject>; expiresAt: number } | undefined;
  let pending: Promise<Map<string, KeyObject> | undefined> | undefined;
  let retryAfterFailure = 0;
  let retryAfterMissingKey = 0;

  async function loadKeys() {
    try {
      const response = await fetchKeys(keyUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
        headers: { accept: 'application/json' },
      });
      const keys = parseKeys(await readKeySet(response));
      cache = { keys, expiresAt: Date.now() + keySetTtlMs };
      return keys;
    } catch {
      retryAfterFailure = Date.now() + failureRetryMs;
      return undefined;
    }
  }

  async function keyFor(kid: string) {
    const now = Date.now();
    const fresh = cache && now < cache.expiresAt ? cache.keys : undefined;
    const cached = fresh?.get(kid);
    if (cached) return cached;
    if (pending) return (await pending)?.get(kid);
    if (now < retryAfterFailure || (fresh && now < retryAfterMissingKey)) return;
    // Cap refreshes caused by arbitrary key IDs while still discovering rotations before expiry.
    if (fresh) retryAfterMissingKey = now + missingKeyRetryMs;
    pending = loadKeys();
    try {
      const keys = await pending;
      if (keys && !keys.has(kid)) retryAfterMissingKey = Date.now() + missingKeyRetryMs;
      return keys?.get(kid);
    } finally {
      pending = undefined;
    }
  }

  return {
    async verify(assertion: string | undefined): Promise<AccessIdentity | undefined> {
      if (typeof assertion !== 'string' || assertion.length > maxAssertionBytes) return;
      const parts = assertion.split('.');
      if (parts.length !== 3) return;
      const headerBytes = base64url(parts[0]);
      const payloadBytes = base64url(parts[1]);
      const signature = base64url(parts[2]);
      if (!headerBytes || !payloadBytes || !signature || signature.length < 256 || signature.length > 512) return;
      try {
        const header = json(headerBytes);
        const claims = json(payloadBytes);
        if (!object(header) || header.alg !== 'RS256' || !identifier(header.kid) ||
          header.crit !== undefined || header.b64 !== undefined || !object(claims) ||
          claims.iss !== issuer || !identifier(claims.sub) || !validTimes(claims)) return;
        const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!audiences.includes(audience) || !audiences.every(identifier)) return;
        const key = await keyFor(header.kid);
        if (!key || !validTimes(claims)) return;
        const input = Buffer.from(parts[0] + '.' + parts[1], 'ascii');
        if (verifySignature('RSA-SHA256', input, { key, padding: constants.RSA_PKCS1_PADDING }, signature)) {
          return { issuer, subject: claims.sub };
        }
      } catch {
        return undefined;
      }
    },
  };
}
