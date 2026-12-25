import {BlockList, createConnection, createServer, isIPv4} from 'node:net';
import {once} from 'node:events';

// Host-side TCP only. The relay has no keys, credentials or access to the Docker socket.
const {FAIRY_LAN_BIND: lan, FAIRY_VPN_PEERS: peers} = process.env;
const home = new BlockList();
home.addSubnet('192.168.0.0', 24);
const tailnet = new BlockList();
tailnet.addSubnet('100.64.0.0', 10);
const allowed = new Set(peers.split(','));
if (!isIPv4(lan) || !home.check(lan) || [...allowed].some(ip => !isIPv4(ip) || !tailnet.check(ip))) {
  throw Error('Invalid NAS network policy');
}
function relay(socket, route) {
  const upstream = createConnection('/sockets/' + route + '.sock');
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
  upstream.on('error', () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
}
const local = createServer(socket => {
  socket.on('error', () => socket.destroy());
  if (!home.check(socket.remoteAddress)) return socket.destroy();
  relay(socket, 'lan');
});
// Only tailscale serve on this trusted host supplies PROXY v1. Never parse this on the LAN listener.
const vpn = createServer(socket => {
  socket.on('error', () => socket.destroy());
  if (socket.remoteAddress !== '127.0.0.1') return socket.destroy();
  socket.setTimeout(4000, () => socket.destroy());
  let header = Buffer.alloc(0);
  function read(chunk) {
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf('\r\n');
    if (end < 0 && header.length < 108) return;
    socket.off('data', read);
    socket.pause();
    socket.setTimeout(0);
    if (end < 0 || end > 106) return socket.destroy();
    const parts = /^PROXY TCP4 ([0-9.]+) [0-9.]+ [0-9]+ [0-9]+$/.exec(header.toString('latin1',0,end));
    if (!parts || !allowed.has(parts[1])) return socket.destroy();
    if (end + 2 < header.length) socket.unshift(header.subarray(end + 2));
    relay(socket, 'vpn');
  }
  socket.on('data', read);
});
local.listen(9443, lan);
await once(local, 'listening');
vpn.listen(19443, '127.0.0.1');
await once(vpn, 'listening');
console.log('NAS private relay ready');
