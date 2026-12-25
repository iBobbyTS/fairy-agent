import {readFile, lstat, unlink} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {nasServer} from '../nas-server.mjs';

process.umask(0o077);
const read = name => readFile('/private/' + name, 'utf8');
const config = {
  portal: process.env.FAIRY_PORTAL_ORIGIN,
  publicKey: JSON.parse(await read('verify.jwk')),
  decryptionKey: JSON.parse(await read('decrypt.jwk')),
  ...JSON.parse(await read('services.json')),
};
async function credentials() {
  return {cert: await read('fullchain.pem'), key: await read('nas.key')};
}
const listeners = [];
for (const route of ['lan', 'vpn']) {
  const path = '/sockets/' + route + '.sock';
  const origin = process.env['FAIRY_' + route.toUpperCase() + '_ORIGIN'];
  const server = await nasServer({...config, route, origin, tls: await credentials()});
  // Do not replace a live peer, symlink or ordinary file on restart.
  try {
    const stat = await lstat(path);
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw Error('Unexpected socket owner');
    const probe = createConnection(path);
    try { await once(probe, 'connect'); throw Error('Gateway already listening'); }
    catch (error) { if (error.code !== 'ECONNREFUSED') throw error; }
    finally { probe.destroy(); }
    await unlink(path);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  server.listen(path);
  await once(server, 'listening');
  listeners.push(server);
}
process.on('SIGHUP', async () => {
  try {
    const tls = await credentials();
    for (const server of listeners) server.setSecureContext(tls);
  } catch { console.error('Failed to reload NAS certificate'); }
});
console.log('NAS gateway ready');
