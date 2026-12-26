// Static, credential-free origin. Chat sends no HTML, user identifier or file to this server.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

function boot(parentOrigin) {
  if (parent === window || !/^#[a-f0-9]{32}$/.test(location.hash)) return;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = event => {
    port1.onmessage = null;
    const html = event.data;
    if (typeof html !== 'string' || new TextEncoder().encode(html).length > 128 * 1024) return;
    const frame = document.createElement('iframe');
    frame.title = 'HTML app';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.onload = () => {
      port1.postMessage('mounted');
      port1.close();
    };
    // The app has a second opaque origin. Neither the port nor the parent document is in its realm.
    frame.srcdoc = html;
    document.body.append(frame);
  };
  parent.postMessage({ type: 'fairy-app-ready', token: location.hash.slice(1) }, parentOrigin, [port2]);
}

export function createSandboxServer(parentOrigin) {
  const parent = new URL(parentOrigin);
  if (parent.origin !== parentOrigin || !(parent.protocol === 'https:' ||
      (parent.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parent.hostname)))) {
    throw new Error('Use an exact HTTPS Chat origin or a loopback HTTP origin.');
  }
  const policy = [
    `frame-ancestors ${parentOrigin}`, 'sandbox allow-scripts', "default-src 'none'",
    "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', 'media-src data: blob:',
    'font-src data:', "connect-src 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'",
    "form-action 'none'", "base-uri 'none'",
  ].join('; ');
  const page = '<!doctype html><meta charset=utf-8><title>Fairy sandbox</title>' +
    '<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:none}</style><body>' +
    `<script>(${boot.toString()})(${JSON.stringify(parentOrigin)})</script>`;
  return createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(), clipboard-read=(), clipboard-write=(), fullscreen=()');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' || req.url !== '/v1/' || req.headers.cookie || req.headers.authorization) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createSandboxServer(process.env.CHAT_PARENT_ORIGIN);
  server.listen(Number(process.env.PORT ?? 18782), process.env.BIND ?? '127.0.0.1');
}
