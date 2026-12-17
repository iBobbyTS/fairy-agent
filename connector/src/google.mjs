import { ConnectorError, ProviderError, responseBody, responseBytes } from './graph.mjs';

const scope = name => 'https://www.googleapis.com/auth/' + name;
const gmailWrite = scope('gmail.compose');
export const googleScopes = {
  gmail: [scope('gmail.readonly')],
  'google-chat': [scope('chat.spaces.readonly'), scope('chat.messages.readonly')],
};
export const googleServices = ['gmail', 'google-chat'];
export const googleCallback = provider => provider === 'google' ? 'gmail' : provider;
export const googleKind = provider => provider === 'gmail' ? 'mail' : 'chat';
export const hasGoogleWrite = auth => auth.scopes.includes(gmailWrite);

export function createGoogleClient({ clientId, clientSecret, redirectUris = {}, fetcher = fetch } = {}) {
  function configured(provider) {
    if (!clientId || !clientSecret || !redirectUris[googleCallback(provider)]) {
      throw new ConnectorError(503, 'Google authorization is not configured for this connector');
    }
    return redirectUris[googleCallback(provider)];
  }

  async function request(url, options = {}, maximum = 8_388_608, binary = false) {
    const res = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      const data = await responseBody(res, 65_536).catch(() => null);
      const error = typeof data?.error === 'string' ? data.error : data?.error?.status;
      throw new ProviderError(res.status, error ?? 'google_error', (Number(res.headers.get('retry-after')) || 0) * 1000, 'Google');
    }
    return binary ? responseBytes(res, maximum) : responseBody(res, maximum);
  }

  function token(params) {
    if (!clientId || !clientSecret) throw new ConnectorError(503, 'Google authorization is not configured');
    return request('https://oauth2.googleapis.com/token', { method: 'POST',
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }) });
  }

  function api(provider, access, path, params = {}, body, method = body === undefined ? 'GET' : 'POST') {
    const base = provider === 'gmail' ? 'https://gmail.googleapis.com/gmail/v1/users/me/'
      : provider === 'google-drive' ? 'https://www.googleapis.com/drive/v3/' : 'https://chat.googleapis.com/v1/';
    const url = new URL(base + path);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, value);
    const binary = (provider === 'google-chat' && path.startsWith('media/') && params.alt === 'media') ||
      (provider === 'google-drive' && (params.alt === 'media' || path.endsWith('/export')));
    return request(url, {
      headers: { authorization: 'Bearer ' + access, ...(body && { 'content-type': 'application/json' }) },
      method, ...(body !== undefined && { body: JSON.stringify(body) }),
    }, binary ? 4 * 1024 * 1024 : provider === 'gmail' && params.format === 'raw' ? 52 * 1024 * 1024 : undefined, binary);
  }

  return {
    authorize(provider, { state, challenge, write, email }) {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: configured(provider),
        response_type: 'code', access_type: 'offline', prompt: 'consent select_account', state,
        code_challenge: challenge, code_challenge_method: 'S256',
        scope: ['openid', 'email', ...(provider === 'google' ? googleServices.flatMap(service => googleScopes[service]) : googleScopes[provider]), ...(write ? [gmailWrite] : [])].join(' '),
        ...(email && { login_hint: email }),
      });
      return url.href;
    },
    exchange(provider, code, verifier) {
      return token({ grant_type: 'authorization_code', redirect_uri: configured(provider), code, code_verifier: verifier });
    },
    refresh(refreshToken) {
      return token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    },
    profile(access) {
      return request('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: 'Bearer ' + access } });
    },
    api,
  };
}
