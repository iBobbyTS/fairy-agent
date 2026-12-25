import {compactDecrypt, importJWK} from 'jose';
import {listener, privateControls} from './direct-server.mjs';
import {json} from './src/code-proxy.ts';
import {nasPath} from './src/nas-path.ts';
import {modelManagement} from './src/model-management.ts';
import {createPortalUpstreams, nasRequestHeaders, portalApi} from './src/portal-upstreams.ts';

// Same network namespace as the existing Chat tunnel. No destination from the client.
function binding(origin) {
  return {fetch(input, options) {
    const {pathname, search} = new URL(input);
    return fetch(origin + pathname + search, options);
  }};
}

export function nasBindings() {
  return {
    NAS_CHAT: binding('http://127.0.0.1:8781'),
    NAS_MODELS: binding('http://model-management:8782'),
    NAS_AMBIENT: binding('http://fairy-ambient:8784'),
    NAS_CONNECTOR: binding('http://fairy-connector:8789'),
  };
}

export async function nasServer({route, origin, portal, publicKey, tls, decryptionKey, interopToken, modelToken, bindings=nasBindings()}) {
  if (!['lan','vpn'].includes(route) || !tls || !interopToken || !modelToken || !decryptionKey?.d || decryptionKey.kty !== 'RSA') {
    throw Error('Invalid private NAS configuration');
  }
  const key = await importJWK(decryptionKey, 'RSA-OAEP-256');
  const {handle} = await privateControls({origin,portal,publicKey,tls,target:'nas:'+route,
    name:'__Host-fairy-nas', methods:'GET, HEAD, POST, PUT, PATCH, DELETE',
    headers:nasRequestHeaders.join(', '),
    async open(sealed) {
      const {plaintext} = await compactDecrypt(sealed, key, {keyManagementAlgorithms:['RSA-OAEP-256'], contentEncryptionAlgorithms:['A256GCM']});
      const assertion = new TextDecoder().decode(plaintext);
      if (!assertion || assertion.length > 8192) throw Error('Missing Access assertion');
      return assertion;
    },
  });
  const env = {...bindings, APP_HOST:new URL(portal).hostname, FAIRY_INTEROP_TOKEN:interopToken, MODEL_ADMIN_TOKEN:modelToken};
  const upstreams = createPortalUpstreams(env, new URL(portal), false);
  async function business(request, url, req, session) {
    // Only after exact Portal Origin + session validation. Reuse the Worker's method, header, path and redirect policies.
    const target = new URL(portal + url.pathname + url.search);
    const headers = new Headers(request.headers);
    headers.delete('sec-fetch-site');
    headers.set('cf-access-jwt-assertion', session.assertion);
    const internal = new Request(target, {method:request.method, headers, body:request.body, duplex:'half', signal:request.signal});
    const response = await modelManagement(internal, target, env, false) ?? await portalApi(internal, target, upstreams);
    if (!response) return json({},404);
    response.headers.set('access-control-expose-headers', 'content-disposition, content-range, accept-ranges, etag, retry-after, content-security-policy, x-content-type-options');
    return response;
  }
  return listener(origin,tls,(request,url,req) => {
    if (!nasPath.test(url.pathname) && !['/direct/challenge','/direct/session'].includes(url.pathname)) return json({},404);
    return handle(request,url,req,business);
  });
}
