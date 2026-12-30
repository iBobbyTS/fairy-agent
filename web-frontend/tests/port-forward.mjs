import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import worker from '../services/gateway/src/index.ts';
import {dshFixture} from './dsh-fixtures.mjs';

const temp=await mkdtemp(join(tmpdir(),'dsh-forward-'));
const servers=[];
let child;
async function start(server){
  servers.push(server);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
function serve(req,res){
  if(req.url==='/redirect'){
    res.writeHead(303,{location:'http://'+req.headers.host+'/next?q=1#section'}).end();
  }else if(req.url==='/edge-redirect'){
    res.writeHead(303,{location:'/cdn-cgi?probe=1#section'}).end();
  }else{
    res.writeHead(200,{'content-type':'application/json','set-cookie':['app_session=one; Domain=.example.test; Secure','CF_Authorization=spoof']});
    res.end(JSON.stringify({path:req.url,cookie:req.headers.cookie,key:req.headers['x-dsh-bridge-key'],origin:req.headers.origin}));
  }
}
try{
  const cert=join(temp,'cert.pem'),key=join(temp,'key.pem'),opensslConfig=join(temp,'openssl.cnf');
  await writeFile(opensslConfig,'[req]\ndistinguished_name=dn\n[dn]\n');
  execFileSync('openssl',['req','-config',opensslConfig,'-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'pipe'});
  let upstreamWs;
  const plain=http.createServer(serve);
  plain.on('upgrade',(req,socket)=>{
    upstreamWs=socket;
    assert.equal(req.url,'/socket');
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.write(Buffer.from([0x81,2,0x6f,0x6b]));
    socket.on('error',()=>{});
  });
  const plainPort=await start(plain);
  const tlsPort=await start(https.createServer({cert:await readFile(cert),key:await readFile(key)},serve));
  const reservation=net.createServer();
  const bridgePort=await start(reservation);
  await new Promise(resolve=>reservation.close(resolve));
  const entries=[{title:'Plain',port:plainPort,protocol:'http'},{title:'TLS',port:tlsPort,protocol:'https'}];
  const config=join(temp,'port-forward.json');
  await writeFile(config,JSON.stringify(entries));
  child=spawn(process.execPath,[dshFixture('integrations/dsh/mac/bridge.mjs')],{
    env:{...process.env,DSH_BRIDGE_SHARED_KEY:'fixture',DSH_BRIDGE_PORT:String(bridgePort),DSH_BRIDGE_REGISTRY:join(temp,'host.json'),NODE_EXTRA_CA_CERTS:cert},
    stdio:['ignore','ignore','pipe']
  });
  const local='http://127.0.0.1:'+bridgePort;
  const api='/bridge/port-forward';
  for(let i=0;i<50;i++){
    try{await fetch(local+api);break;}catch{await delay(50);}
  }
  assert.equal((await fetch(local+api)).status,403);
  const env={APP_HOST:'agent.example.test',DSH_DEVICE_HOST:'code.example.test',DSH_FORWARD_HOST:'forward.example.test',BRIDGE_KEY_PC1:'fixture',
    PC1:{fetch(url,options){return fetch(local+new URL(url).pathname+new URL(url).search,{...options,duplex:'half'});}}};
  const access={access:{aud:'fixture'}};
  const dashboard='https://agent.example.test';
  const forward='https://forward.example.test';
  const site=forward+'/port-forward/pc1/'+plainPort;
  const call=(url,opts,ctx=access)=>worker.fetch(new Request(url,opts),env,ctx);
  const list=await (await call(dashboard+'/api/port-forward')).json();
  assert.deepEqual(list.services,[{device:'pc1',title:'Plain',port:plainPort,url:forward+'/port-forward/pc1/'+plainPort+'/'},{device:'pc1',title:'TLS',port:tlsPort,url:forward+'/port-forward/pc1/'+tlsPort+'/'}]);
  assert.equal((await call(site+'/',undefined,{})).status,403);
  assert.equal((await call(forward+'/port-forward/pc1/65536/')).status,404);
  assert.equal((await call(dashboard+new URL(site).pathname+'/')).status,404);
  assert.deepEqual(list.unavailableDevices,[]);
  assert.equal((await call(dashboard+'/api/port-forward',{method:'POST'})).status,404);
  assert.equal((await call(site+'/',{method:'POST',headers:{origin:'https://bad.example.test'}})).status,403);

  assert.equal((await call(forward+'/api/chat/threads',{headers:{referer:site+'/'}})).status,404);
  assert.equal((await call(forward+'/api/platform/models',{headers:{referer:site+'/'}})).status,404);
  const modulePath='/node_modules/payload.js?v=1';
  const headers={referer:site+'/dashboard'};
  const fallback=await call(forward+modulePath,{headers});
  assert.equal(fallback.status,307);
  assert.equal(fallback.headers.get('location'),new URL(site).pathname+modulePath);
  assert.equal(fallback.headers.get('cache-control'),'no-store');
  assert.equal((await (await call(forward+fallback.headers.get('location'))).json()).path,modulePath);
  const tlsSite=forward+'/port-forward/pc1/'+tlsPort;
  const apiFallback=await call(forward+'/api/app-data',{method:'HEAD',headers:{referer:tlsSite+'/dashboard'}});
  assert.equal(apiFallback.status,307);
  assert.equal(apiFallback.headers.get('location'),new URL(tlsSite).pathname+'/api/app-data');
  for(const referer of [undefined,forward+'/',site.replace('forward.example.test','foreign.example.test')+'/dashboard',forward+'/port-forward/unknown/1013/',forward+'/port-forward/pc1/65536/','invalid']){
    assert.equal((await call(forward+modulePath,referer?{headers:{referer}}:undefined)).status,404);
  }
  assert.equal((await call(forward+modulePath,{headers},{})).status,403);
  assert.equal((await call(forward+modulePath,{method:'POST',headers})).status,404);
  assert.equal((await call(forward+modulePath,{headers:{...headers,upgrade:'websocket'}})).status,404);
  for(const path of ['/cdn-cgi?probe=1','/cdn-cgi/','/cdn-cgi/rum','/cdn-cgi/image/example']){
    assert.equal((await call(forward+path,{headers})).status,404);
  }
  assert.equal((await call(forward+'/cdn-cgi-app',{headers})).headers.get('location'),new URL(site).pathname+'/cdn-cgi-app');
  assert.equal((await (await call(site+'/cdn-cgi/rum',{headers})).json()).path,'/cdn-cgi/rum');
  assert.equal((await call(dashboard+'/api/port-forward',{headers})).status,200);
  assert.equal((await call(tlsSite+'/assets.js',{headers})).status,200);
  const unlisted=await call(forward+modulePath,{headers:{referer:forward+'/port-forward/pc1/'+bridgePort+'/dashboard'}});
  assert.equal((await call(forward+unlisted.headers.get('location'))).status,404);

  const response=await call(site+'/assets/site.js?v=1',{headers:{cookie:'dshpf_pc1_'+plainPort+'_app_session=one; CF_Authorization=never'}});
  assert.deepEqual(await response.json(),{path:'/assets/site.js?v=1',cookie:'app_session=one'});
  assert.deepEqual(response.headers.getSetCookie(),['dshpf_pc1_'+plainPort+'_app_session=one; Secure; Path=/port-forward/pc1/'+plainPort+'/; Secure','dshpf_pc1_'+plainPort+'_CF_Authorization=spoof; Path=/port-forward/pc1/'+plainPort+'/; Secure']);
  assert.equal((await call(site+'/redirect')).headers.get('location'),'/port-forward/pc1/'+plainPort+'/next?q=1#section');
  assert.equal((await call(site+'/edge-redirect')).headers.get('location'),'/cdn-cgi?probe=1#section');
  const post=await call(site+'/edit',{method:'POST',headers:{origin:forward},body:'value'});
  assert.equal((await post.json()).origin,'http://127.0.0.1:'+plainPort);
  assert.equal((await call(forward+'/port-forward/pc1/'+tlsPort+'/')).status,200);

  const socket=net.createConnection(bridgePort,'127.0.0.1');
  try{
    await once(socket,'connect');
    socket.write('GET '+api+'/'+plainPort+'/socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nx-dsh-bridge-key: fixture\r\n\r\n');
    let reply=Buffer.alloc(0);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('WebSocket fixture timed out')),3000);
      socket.on('data',data=>{
        reply=Buffer.concat([reply,data]);
        if(reply.includes(Buffer.from([0x81,2,0x6f,0x6b]))){clearTimeout(timer);resolve();}
      });
      socket.on('error',error=>{clearTimeout(timer);reject(error);});
    });
    assert.match(reply.toString(),/^HTTP\/1\.1 101/);
  }finally{socket.destroy();upstreamWs?.destroy();}

  await new Promise(resolve=>plain.close(resolve));
  assert.equal((await call(site+'/')).status,502);
  await writeFile(config,JSON.stringify([{...entries[0],port:bridgePort}]));
  assert.equal((await fetch(local+api,{headers:{'x-dsh-bridge-key':'fixture'}})).status,500);
  console.log('PASS: config and allowlist, Access and origin checks, HTTP, HTTPS, assets, cookies, Referer fallback, redirects, WebSocket bridge, and offline failure');
}finally{
  if(child&&!child.killed){child.kill();await once(child,'exit');}
  for(const server of servers){server.closeAllConnections?.();server.close();}
  await rm(temp,{recursive:true,force:true});
}
