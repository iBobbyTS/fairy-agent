const GRAPH = new URL('https://graph.microsoft.com/v1.0/');
const SCOPES = ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.Read'];

export class ConnectorError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class ProviderError extends Error {
  constructor(status, code, retryMs = 0, provider = 'Microsoft') {
    super(`${provider} API request failed (${status})`);
    this.status = status;
    this.code = code;
    this.retryMs = retryMs;
  }
}

export async function responseBody(response, maximum) {
  const bytes = await responseBytes(response, maximum);
  return bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
}

export async function responseBytes(response, maximum) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new ConnectorError(413, 'Provider API response is too large');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function trustedGraphUrl(path) {
  const url = new URL(path, GRAPH);
  if (url.origin !== GRAPH.origin || !url.pathname.startsWith('/v1.0/') || url.username || url.password || url.hash) {
    throw new Error('Invalid Microsoft Graph continuation link');
  }
  return url;
}

export function createGraphClient({ clientId, clientSecret, redirectUri, tenant = 'common', fetcher = fetch }) {
  if (!/^(?:common|organizations|consumers|[A-Za-z0-9.-]+)$/.test(tenant)) throw new Error('Invalid Microsoft tenant');
  const oauth = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/`;

  async function send(url, options, maximum) {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    let body;
    try {
      body = await responseBody(response, maximum);
    } catch (error) {
      if (response.ok) throw error;
    }
    if (!response.ok) {
      const value = response.headers.get('retry-after');
      const delay = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? '') - Date.now();
      const code = body?.error?.code ?? body?.error;
      throw new ProviderError(response.status, typeof code === 'string' ? code : '', Math.max(0, delay || 0));
    }
    return body;
  }

  async function token(parameters) {
    if (!clientId || !clientSecret || !redirectUri) throw new ConnectorError(503, 'Outlook OAuth is not configured');
    const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...parameters });
    return send(new URL('token', oauth), { method: 'POST', body }, 65_536);
  }

  return {
    authorize({ state, challenge, calendarWrite = false }) {
      if (!clientId || !clientSecret || !redirectUri) throw new ConnectorError(503, 'Outlook OAuth is not configured');
      const url = new URL('authorize', oauth);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', response_mode: 'query',
        scope: SCOPES.map(scope => calendarWrite && scope === 'Calendars.Read' ? 'Calendars.ReadWrite' : scope).join(' '), state, prompt: 'select_account', code_challenge: challenge, code_challenge_method: 'S256',
      });
      return url.href;
    },
    exchange(code, verifier) {
      return token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    },
    refresh(refreshToken) {
      return token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    },
    request(accessToken, path, { body, method = body === undefined ? 'GET' : 'POST', html = false, etag } = {}) {
      const url = trustedGraphUrl(path);
      const headers = {
        authorization: `Bearer ${accessToken}`,
        prefer: `IdType="ImmutableId", outlook.body-content-type="${html ? 'html' : 'text'}", odata.maxpagesize=25`,
        ...(etag && { 'if-match': etag }),
      };
      const options = body === undefined ? { method, headers } : {
        method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
      };
      return send(url, options, 6 * 1024 * 1024);
    },
    async uploadMailAttachment(value, bytes) {
      const url = new URL(value);
      if (url.origin !== 'https://outlook.office.com' || url.username || url.password || url.hash ||
          !url.pathname.includes('/AttachmentSessions(')) {
        throw new ConnectorError(502, 'Outlook returned an invalid attachment upload URL');
      }
      const chunkBytes = 3 * 1024 * 1024;
      for (let start = 0; start < bytes.length; start += chunkBytes) {
        const end = Math.min(start + chunkBytes, bytes.length);
        const body = bytes.subarray(start, end);
        const response = await fetcher(url, {
          method: 'PUT', body, redirect: 'error', signal: AbortSignal.timeout(20_000),
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length),
            'content-range': `bytes ${start}-${end - 1}/${bytes.length}` },
        });
        await response.body?.cancel();
        if (end === bytes.length ? response.status !== 201 : ![200, 202].includes(response.status)) {
          throw new ConnectorError(502, 'Outlook did not finish uploading the attachment');
        }
      }
    },
    continuation(value) {
      if (typeof value !== 'string' || !value) throw new Error('Microsoft Graph did not return a continuation link');
      return trustedGraphUrl(value).href;
    },
  };
}
