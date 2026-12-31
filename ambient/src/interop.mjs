export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function id(value, label = 'identifier') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) throw new HttpError(400, 'Invalid ' + label);
  return value;
}

export function text(value, label, max = 8000, optional = false) {
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) throw new HttpError(400, 'Invalid ' + label);
  return value.trim();
}

export function peerClient(base, token, extraHeaders = {}, connector = false) {
  if (!base) return async () => { throw new HttpError(503, 'The service is not configured.'); };
  const endpoint = new URL(base);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Invalid service URL');
  return async (path, payload, signal, timeoutMs) => {
    const limit = timeoutMs ?? (connector ? (['read_mail_attachment', 'read_chat_attachment'].includes(payload?.action) ? 360_000 : 45_000) : 15_000);
    const timeout = AbortSignal.timeout(limit);
    const response = await fetch(new URL(path, endpoint), {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { ...extraHeaders, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!response.ok) {
      const detail = connector ? await response.json().catch(() => null) : null;
      throw new HttpError(response.status, detail?.error || 'Peer request returned HTTP ' + response.status);
    }
    return response.json();
  };
}

// Streams a library revision's bytes from Chat. This route is independent of the execution container, so Ambient
// can attach a file even when its native execution tools are disabled. The caller enforces the byte limit while
// reading the body and cancels the stream when it stops early.
export function createChatInput(env = process.env) {
  const base = env.FAIRY_CHAT_URL;
  if (!base) return async () => { throw new HttpError(503, 'The Chat service is not configured.'); };
  const endpoint = new URL(base);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Invalid service URL');
  const token = env.FAIRY_CHAT_TOKEN || env.FAIRY_INTEROP_TOKEN;
  return async (revisionId, signal) => {
    const timeout = AbortSignal.timeout(5 * 60_000);
    return fetch(new URL('/internal/v1/execution/input/' + encodeURIComponent(revisionId), endpoint), {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };
}

export function createPeers(env = process.env) {
  const token = env.FAIRY_INTEROP_TOKEN;
  const headers = env.FAIRY_CODE_ACCESS_CLIENT_ID && env.FAIRY_CODE_ACCESS_CLIENT_SECRET ? {
    'cf-access-client-id': env.FAIRY_CODE_ACCESS_CLIENT_ID,
    'cf-access-client-secret': env.FAIRY_CODE_ACCESS_CLIENT_SECRET,
  } : {};
  return {
    connector: peerClient(env.FAIRY_CONNECTOR_URL, env.FAIRY_CONNECTOR_TOKEN ?? token, {}, true),
    peers: {
      chat: peerClient(env.FAIRY_CHAT_URL, env.FAIRY_CHAT_TOKEN ?? token),
      code: env.FAIRY_CODE_URL && env.FAIRY_CODE_TOKEN?.trim()
        ? peerClient(env.FAIRY_CODE_URL, env.FAIRY_CODE_TOKEN, headers) : undefined,
    },
  };
}
