import {modules, script} from '../../../apps/web/.portal-shell/portal.mjs';
import type {DeviceSummary, PortalProps} from '../../../apps/web/src/types.ts';
import type {PortalUpstreams} from './portal-upstreams.ts';
import type {WorkerEnv} from './types.ts';
import render from './mobile-page.ts';
import appIcons from './app-icons.ts';
import {portalWorker} from './portal-service-worker.ts';

const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; media-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self' https://tiles.openfreemap.org https://*.tile.openfreemap.org https://server.arcgisonline.com; frame-src 'self' __DEVICE_ORIGIN__; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const manifest = {
  id: '/', name: 'Fairy', short_name: 'Fairy', start_url: '/#code', scope: '/',
  display: 'standalone', background_color: '#0e0e0e', theme_color: '#0e0e0e',
  icons: [192, 512].map(size => ({src: `/icons/white-whale-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any maskable'})),
};

export async function portalResponse(request: Request, url: URL, env: WorkerEnv, upstreams: PortalUpstreams,
  headers: Record<string, string>, loadDevices: () => Promise<DeviceSummary[]>, codeOrigin?: string, nas?: PortalProps['nas']) {
  const destinations = Object.values(nas ?? {}).filter((v): v is string => !!v);
  const path = url.pathname;
  if (request.method === 'GET' && path === '/sw.js') {
    return new Response(portalWorker(destinations), {headers: {...headers, 'content-type': 'application/javascript', 'service-worker-allowed': '/'}});
  }
  if (Object.hasOwn(appIcons, path) && ['GET', 'HEAD'].includes(request.method)) {
    const icon = request.method === 'HEAD' ? null : Uint8Array.from(atob(appIcons[path as keyof typeof appIcons]), c => c.charCodeAt(0));
    return new Response(icon, {headers: {...headers, 'content-type': 'image/png'}});
  }
  if (request.method === 'GET' && path === '/manifest.webmanifest') {
    return new Response(JSON.stringify(manifest), {headers: {...headers, 'content-type': 'application/json; charset=utf-8'}});
  }
  const readAsset = ['GET', 'HEAD'].includes(request.method);
  if (path === '/__portal/shell.js' && readAsset) {
    return new Response(request.method === 'HEAD' ? null : script, {headers: {
      ...headers, 'content-type': 'application/javascript; charset=utf-8', 'cross-origin-resource-policy': 'same-origin',
    }});
  }
  // A module the shell loads when it needs it, as the field a text file is written in.
  const chunk = '/__portal/chunks/';
  if (readAsset && path.startsWith(chunk) && Object.hasOwn(modules, path.slice(chunk.length))) {
    return new Response(request.method === 'HEAD' ? null : modules[path.slice(chunk.length)], {headers: {
      ...headers, 'content-type': 'application/javascript; charset=utf-8', 'cross-origin-resource-policy': 'same-origin',
    }});
  }
  if (path === '/__portal' || path.startsWith('/__portal/')) {
    const service = Object.values(upstreams).find(service => service.module === path && service.base);
    if (service?.binding && readAsset) {
      try {
        const asset = await service.binding.fetch(new URL('/chat-portal.js', service.base), {
          method: request.method, redirect: 'manual', signal: AbortSignal.timeout(10000),
        });
        if (asset.ok && asset.headers.get('content-type')?.startsWith('text/javascript')) {
          return new Response(asset.body, {
            headers: {...headers, 'content-type': 'text/javascript; charset=utf-8', 'cross-origin-resource-policy': 'same-origin'},
          });
        }
        await asset.body?.cancel();
      } catch {
        // Device routes and the shell stay available while the NAS restarts.
      }
      return new Response('Chat module unavailable', {status: 502, headers});
    }
    if (service && env.PORTAL_ASSETS && readAsset) {
      const asset = await env.PORTAL_ASSETS.fetch(new Request(url, {method: request.method}));
      if (asset.ok) {
        return new Response(asset.body, {headers: {...headers, 'content-type': 'application/javascript; charset=utf-8', 'cross-origin-resource-policy': 'same-origin'}});
      }
    }
    return new Response('Not Found', {status: 404, headers});
  }
  if (request.method === 'GET' && path === '/') {
    const {chat} = upstreams;
    const devices = await loadDevices();
    const direct = devices.flatMap(d => [d.lanOrigin, d.vpnOrigin, d.directOrigin]).filter(Boolean);
    const policy = csp.replace(' __DEVICE_ORIGIN__', [codeOrigin, ...direct].filter(Boolean).map(origin => ' ' + origin).join(''))
      .replace("connect-src 'self'", ["connect-src 'self'", ...direct, ...destinations].join(' '));
    return new Response(render({
      devices, nas,
      chat: (env.PORTAL_ASSETS || chat.binding) && chat.base && chat.module ? {module: chat.module, apiBase: chat.prefix} : undefined,
    }), {
      headers: {...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': policy},
    });
  }
}
