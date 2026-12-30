import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, writeFile, chmod, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const root=fileURLToPath(new URL('..',import.meta.url));
const bridge=fileURLToPath(new URL('../integrations/dsh/mac/bridge.mjs',import.meta.url));
const temp=await mkdtemp(join(tmpdir(),'dsh-cf-test-'));
// Windows can reserve TCP ranges (Hyper-V/WSL), so take a port the OS just handed out
// instead of assuming adjacent ports are free.
function freePort(){return new Promise((res,rej)=>{const s=net.createServer();s.once('error',rej);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>res(p));});});}
function listen(s){return new Promise(r=>s.listen(0,'127.0.0.1',r));}
const host=http.createServer((req,res)=>{
 if(req.url.startsWith('/?token=secret')){res.writeHead(303,{'set-cookie':'dsh-auth-test=good; HttpOnly; SameSite=Strict','location':'/'});return res.end();}
 if(req.headers.cookie!=='dsh-auth-test=good') {res.writeHead(401);return res.end('no auth');}
 res.writeHead(200,{'content-type':'text/plain','set-cookie':'private-cookie=never-forward'});res.end('dsh-host:'+req.url);
});
host.on('upgrade',(req,socket)=>{
 assert.equal(req.headers.cookie,'dsh-auth-test=good');
 assert.equal(req.headers['x-dsh-bridge-key'],undefined);
 socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
});
await listen(host);
const port=host.address().port;const reg=join(temp,'host.json');
const webport=await freePort();
// On POSIX the 0600 mode is what makes the registry acceptable; on Windows chmod is a no-op
// and the bridge is expected to accept the same file (see integrations/dsh/mac/bridge.mjs loadSnapshot).
await writeFile(reg,JSON.stringify({url:`http://127.0.0.1:${port}/?token=secret`,port,pluginVersion:'0.8.0',pluginUpdate:'current',updatedAt:new Date().toISOString()}),{mode:0o600});await chmod(reg,0o600);
const child=spawn(process.execPath,[bridge],{env:{...process.env,DSH_BRIDGE_PORT:String(webport),DSH_BRIDGE_SHARED_KEY:'testkey',DSH_BRIDGE_REGISTRY:reg,DSH_TEST_MODE:'1',DSH_TEST_RUNNING:'1',DSH_BRIDGE_IDLE_MS:'180000'},stdio:['ignore','ignore','pipe']});
let stderr='';child.stderr.on('data',c=>stderr+=c);
async function fetchEventually(url,init){for(let i=0;i<50;i++){try{return await fetch(url,init);}catch{await delay(60)}}throw Error('bridge failed to listen: '+stderr);}
const base=`http://127.0.0.1:${webport}`;
try{
  const forbidden=await fetchEventually(base+'/bridge/status');assert.equal(forbidden.status,403);
  assert.equal((await fetch(base+'/bridge/notifications')).status,403);
  const notification={id:'fixture',kind:'approval',sessionId:'main',time:Date.now(),project:'',name:''};
  await writeFile(join(temp,'notifications.json'),JSON.stringify([{...notification,name:undefined}]),{mode:0o600});
  assert.equal((await fetch(base+'/bridge/notifications',{headers:{'x-dsh-bridge-key':'testkey'}})).status,500);
  await writeFile(join(temp,'notifications.json'),JSON.stringify([notification]),{mode:0o600});
  // A fresh viewing report is exposed as an on-screen session; stale entries are filtered out.
  const views=join(temp,'views.json');
  await writeFile(views,JSON.stringify({main:Date.now(),gone:Date.now()-600000}),{mode:0o600});await chmod(views,0o600);
  assert.deepEqual(await (await fetch(base+'/bridge/notifications',{headers:{'x-dsh-bridge-key':'testkey'}})).json(),{ok:true,events:[notification],openSessions:['main']});
  await rm(views,{force:true});
  assert.deepEqual(await (await fetch(base+'/bridge/notifications',{headers:{'x-dsh-bridge-key':'testkey'}})).json(),{ok:true,events:[notification],openSessions:[]});
  const st=await fetchEventually(base+'/bridge/status',{headers:{'x-dsh-bridge-key':'testkey'}});assert.equal(st.status,200);let js=await st.json();assert.equal(js.state,'ready');assert.equal(js.profile,'desktop');assert.equal(js.pluginVersion,'0.8.0');assert.equal('pluginUpdate' in js,false);
  const headers={'x-dsh-bridge-key':'testkey'};
  assert.equal((await fetch(base+'/test')).status,403);
  assert.equal((await fetch(base+'/test',{headers:{'x-dsh-bridge-key':'wrong'}})).status,403);
  const proxy=await fetchEventually(base+'/test',{headers});assert.equal(proxy.status,200);assert.equal(await proxy.text(),'dsh-host:/test');assert.equal(proxy.headers.get('set-cookie'),null);
  async function handshake(key) {
    const socket=net.connect(webport,'127.0.0.1');
    try {
      await once(socket,'connect');
      const reply=once(socket,'data');
      socket.write('GET /test HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+
        (key ? 'X-DSH-Bridge-Key: '+key+'\r\n' : '')+'\r\n');
      return (await reply)[0].toString();
    } finally { socket.destroy(); }
  }
  assert.match(await handshake(),/^HTTP\/1\.1 403/);
  assert.match(await handshake('testkey'),/^HTTP\/1\.1 101/);
  const start=await fetchEventually(base+'/bridge/start',{method:'POST',headers:{'x-dsh-bridge-key':'testkey'}});assert.equal(start.status,501);
  console.log('PASS: bridge status / forbidden / local token auth / transparent HTTP / token secrecy / launch protection');
}finally{child.kill('SIGTERM');host.close();await rm(temp,{recursive:true,force:true});}
