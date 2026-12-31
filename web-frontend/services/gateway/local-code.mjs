import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { isAbsolute } from 'node:path';
import { routeCodeRequest } from './src/code-delegations.ts';

const host = '127.0.0.1';
const port = 8790;

function privateFile(path, maxBytes) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Expected absolute path');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > maxBytes) {
      throw Error('Expected a private file owned by the current user');
    }
    return readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
}

// No proxy environment, DNS resolution, redirects, or caller-selected destination. The
// Worker uses a VPC binding per device; here the equivalent is a trusted loopback port.
function loopbackBridge(port) {
  return { async fetch(url, { method, headers, body, signal }) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const req = httpRequest({ hostname: host, port, agent: false, path: '/bridge/delegations' + url.search,
      method, headers, signal }, resolve);
    req.on('error', reject);
    req.end(body);
    const response = await promise;
    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      response.destroy();
      return new Response(null, { status: status >= 400 ? status : 502 });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      // Completed resume receipts carry the entire final text, including large UTF-8 answers.
      if ((size += chunk.length) > 16 * 1024 * 1024) throw Error('Invalid bridge response');
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks), { status });
  } };
}

function configuredDevices(file, token) {
  if (!/^[!-~]{32,1000}$/.test(token ?? '')) throw Error('Invalid Code token');
  const rows = JSON.parse(privateFile(file, 64 * 1024));
  if (!Array.isArray(rows) || !rows.length) throw Error('Missing devices');
  const devices = new Map();
  const ports = new Set([port]);
  const keys = new Set([token]);
  for (const row of rows) {
    const { id, label, port, keyFile } = row;
    if (Object.keys(row).some(name => !['id', 'label', 'port', 'keyFile'].includes(name)) ||
        typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,159}$/.test(id) || devices.has(id) ||
        typeof label !== 'string' || !label.trim() || label.length > 160 ||
        !Number.isInteger(port) || port < 1024 || port > 65535 || ports.has(port)) {
      throw Error('Invalid device');
    }
    const key = privateFile(keyFile, 128);
    if (!/^[a-f0-9]{64}$/.test(key) || keys.has(key)) throw Error('Invalid bridge key');
    devices.set(id, { id, label, key, bridge: loopbackBridge(port) });
    keys.add(key);
    ports.add(port);
  }
  return devices;
}

export function localCodeServer({ FAIRY_CODE_DEVICES_FILE: file, FAIRY_CODE_TOKEN: token }) {
  const devices = configuredDevices(file, token);
  return createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    if (req.method === 'GET' && req.url === '/healthz') {
      res.setHeader('content-type', 'application/json');
      return res.end('{"ok":true}');
    }
    try {
      const url = new URL('http://' + host + ':' + port + req.url);
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const request = new Request(url, { method: req.method, headers: req.headers, signal: controller.signal,
        ...(req.method === 'POST' && { body: req, duplex: 'half' }) });
      const result = await routeCodeRequest(request, url, token, () => devices);
      if (!result) return res.writeHead(404).end();
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(await result.text());
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    } finally { req.resume(); }
  });
}

if (import.meta.main) {
  try {
    const server = localCodeServer(process.env);
    if (process.argv.length === 3 && process.argv[2] === '--check') {
      console.log('Local Code configuration valid.');
    } else if (process.argv.length === 2) {
      server.on('error', () => {
        console.error('Local Code could not listen on 127.0.0.1:8790.');
        process.exitCode = 1;
      });
      server.listen(port, host);
    } else throw Error('Invalid arguments');
  } catch {
    // Never echo configuration, paths, JSON parse failures or credentials.
    console.error('Check FAIRY_CODE_TOKEN and FAIRY_CODE_DEVICES_FILE, including private key file permissions.');
    process.exitCode = 1;
  }
}
