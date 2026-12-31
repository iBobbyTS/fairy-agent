import assert from 'node:assert/strict';
import worker from '../services/gateway/src/index.ts';
function bridgeMock(state){return {async fetch(req){
 if(req.endsWith('/bridge/status'))return Response.json({ok:true,profile:'desktop',state,appRunning:state!=='app_stopped',hostReady:state==='ready'});
 if(req.endsWith('/bridge/start'))return Response.json({ok:true,code:'launch_requested'},{status:202});
 throw Error('unknown backend route');
}};}
const code='https://code.example.com';
const forwardOrigin='https://forward.example.com';
const origins={APP_HOST:'agent.example.com',DSH_DEVICE_HOST:'code.example.com',DSH_FORWARD_HOST:'forward.example.com'};
const env={...origins,MAC1:bridgeMock('app_stopped'),BRIDGE_KEY_MAC1:'secret',PC1:bridgeMock('ready'),BRIDGE_KEY_PC1:'secret-pc'};
const context={access:{aud:'mock-access'}};

const page=await worker.fetch(new Request('https://agent.example.com/'),env,context);
const html=await page.text();
assert.equal(page.status,200);
assert.match(html,/<title>Fairy<\/title>/);
assert.match(html,/<meta name="apple-mobile-web-app-title" content="Fairy">/);
const manifest=await (await worker.fetch(new Request('https://agent.example.com/manifest.webmanifest'),env,context)).json();
assert.deepEqual([manifest.id,manifest.name,manifest.short_name],['/','Fairy','Fairy']);
assert.match(html,/Mac 1/);assert.match(html,/PC 1/);
// The Worker publishes the initial device data and a same-origin Svelte shell module.
const [,data]=/<script id="portal-data" type="application\/json">([^<]*)<\/script>/.exec(html);
assert.deepEqual(JSON.parse(data).devices.map(device=>device.id),['mac1','pc1']);
assert.match(html,/<script type="module" src="\/__portal\/shell\.js"><\/script>/);
assert.match(page.headers.get('content-security-policy'),/frame-src 'self' https:\/\/code\.example\.com/);
assert.match(html,/interactive-widget=resizes-content/);
assert.match(html,/height:var\(--vvh,100dvh\)/);
const shell=await worker.fetch(new Request('https://agent.example.com/__portal/shell.js'),env,context);
assert.equal(shell.status,200);
assert.match(shell.headers.get('content-type'),/^application\/javascript/);
assert.equal(shell.headers.get('cross-origin-resource-policy'),'same-origin');
const shellText=await shell.text();
// The shell is made of modules and loads more when it needs them. Each is served from its own address, as it was built.
const {modules}=await import('../apps/web/.portal-shell/portal.mjs');
const loaded=[...shellText.matchAll(/["'](\/__portal\/chunks\/[^"']+)["']/g)].map(m=>m[1]);
assert.equal(loaded.length,1);
const main=await worker.fetch(new Request('https://agent.example.com'+loaded[0]),env,context);
assert.equal(main.status,200);
assert.equal(main.headers.get('content-type'),'application/javascript; charset=utf-8');
assert.match(await main.text(),/visualViewport/);
for(const [name,code] of Object.entries(modules)){
  const path='https://agent.example.com/__portal/chunks/'+name;
  const chunk=await worker.fetch(new Request(path),env,context);
  assert.equal(chunk.status,200);
  assert.equal(await chunk.text(),code);
  assert.equal((await worker.fetch(new Request(path),env,{})).status,403);
}
assert.equal((await worker.fetch(new Request('https://agent.example.com/__portal/chunks/unknown.js'),env,context)).status,404);
assert.equal((await worker.fetch(new Request('https://agent.example.com/__portal/shell.js'),env,{})).status,403);

const devices=(await (await worker.fetch(new Request('https://agent.example.com/api/devices'),env,context)).json());
assert.deepEqual(devices.map(d=>[d.id,d.state]),[['mac1','app_stopped'],['pc1','ready']]);

const versioned=info=>({async fetch(){return Response.json({ok:true,profile:'desktop',state:'ready',...info});}});
for(const [info,expected] of [
  [{pluginVersion:'0.0.0'},'legacy_plugin'],
  [{managedUpdates:true,pluginVersion:'0.0.0'},'legacy_plugin'],
  [{managedUpdates:true,pluginVersion:'0.9.0'},null],
  // Managed Bridge with a manually installed plugin reports no pluginUpdate.
  [{deviceOnline:true,appRunning:true,hostReady:true,managedUpdates:true,pluginVersion:'0.9.1',time:'2026-12-02T00:00:00Z'},null],
  [{managedUpdates:true,pluginVersion:null},'legacy_plugin'],
  [{managedUpdates:true},'legacy_plugin'],
  [{managedUpdates:true,pluginVersion:'0.0.0',pluginUpdate:'current'},'legacy_plugin'],
  [{managedUpdates:true,pluginVersion:'0.9.0',pluginUpdate:'restart_required'},null],
  [{pluginVersion:'0.8.0'},'legacy_plugin'],
  [{pluginVersion:'0.9.0'},null],
  [{pluginVersion:'999.0.0'},null],
  [{pluginVersion:null},'legacy_plugin'],
  [{},'bridge_update'],
  [{state:'app_stopped',pluginVersion:'0.4.0'},null],
  [{state:'host_starting',pluginVersion:'0.4.0'},null],
]){
  const versionEnv={...env,PC1:versioned(info)};
  const result=await worker.fetch(new Request('https://agent.example.com/api/devices'),versionEnv,context);
  assert.equal((await result.json()).find(device=>device.id==='pc1').restartStatus,expected,JSON.stringify(info));
}

const noAuth=await worker.fetch(new Request('https://agent.example.com/'),env,{});assert.equal(noAuth.status,403);

const csrf=await worker.fetch(new Request('https://agent.example.com/api/devices/pc1/start',{method:'POST',headers:{origin:'https://attacker.com','content-type':'application/json'},body:'{}'}),env,context);assert.equal(csrf.status,403);

const jsonType='Application/JSON ; charset=UTF-8';
const post=(path,type,body='{}',bindings=env)=>worker.fetch(new Request('https://agent.example.com'+path,{
  method:'POST',headers:{origin:'https://agent.example.com','content-type':type},body,
}),bindings,context);
for(const type of ['application/json',jsonType])assert.equal((await post('/api/devices/pc1/start',type)).status,202);
assert.equal((await post('/api/devices/pc1/start','application/jsonp')).status,403);
const notifications={...env,NOTIFICATIONS:{idFromName:name=>name,get:()=>({fetch:()=>Response.json({ok:true})})}};
const notify=(type,body)=>post('/api/notifications/test',type,body,notifications);
assert.equal((await notify(jsonType)).status,200);
assert.equal((await notify('text/plain; charset=utf-8')).status,403);
assert.equal((await notify(jsonType,'x'.repeat(8193))).status,413);

// A device with no binding yet is not listed, and its start route reports not_configured.
const missing=await worker.fetch(new Request('https://agent.example.com/api/devices/pc1/start',{method:'POST',headers:{origin:'https://agent.example.com','content-type':'application/json'},body:'{}'}),{...origins,MAC1:env.MAC1,BRIDGE_KEY_MAC1:'secret'},context);
assert.equal(missing.status,503);assert.equal((await missing.json()).code,'not_configured');
const unknown=await worker.fetch(new Request('https://agent.example.com/api/devices/mac2/start',{method:'POST',headers:{origin:'https://agent.example.com','content-type':'application/json'},body:'{}'}),env,context);
assert.equal(unknown.status,503);

const down={...origins,MAC1:{async fetch(){throw Error('offline')}},BRIDGE_KEY_MAC1:'secret'};
const fail=await worker.fetch(new Request('https://agent.example.com/api/devices'),down,context);assert.equal((await fail.json())[0].state,'connector_offline');
console.log('PASS: worker Access / two devices / per-device launch / CSRF / offline fallback');
// All device traffic has an explicit path; cookies never select a computer.
assert.doesNotMatch(html,/id="open-tab"|mac1\.agent\.example/);
for(const host of ['ibobby.app','mac1.ibobby.app','pc1.ibobby.app','dsh.ibobby.app'])assert.equal((await worker.fetch(new Request('https://'+host+'/'),{...env,APP_HOST:'agent.ibobby.app'},{})).status,404);
let forwarded;
const proxyEnv={...origins,MAC1:{async fetch(url,init){
  forwarded={url:String(url),init};
  if(String(url).includes('/api/session/'))return Response.json({result:{ok:true,value:{items:[]}}},{headers:{'content-type':jsonType}});
  if(init.headers.get?.('upgrade'))return {status:101};
  return new Response('asset',{headers:{'set-cookie':'private=token','location':'/next'}});
}},BRIDGE_KEY_MAC1:'secret'};
const portal='https://agent.example.com';
const assetPath='/devices/mac1/plugins/test.js?rev=1';
const retired=await worker.fetch(new Request('https://agent.ibobby.app'+assetPath),proxyEnv,context);
assert.equal(retired.status,404);
assert.equal(retired.headers.get('location'),null);
for (const path of [assetPath, '/port-forward/mac1/8080/']) {
  const retiredPath=await worker.fetch(new Request(portal+path),proxyEnv,context);
  assert.equal(retiredPath.status,404);
  assert.equal(retiredPath.headers.get('location'),null);
}
assert.equal(forwarded,undefined);
assert.equal((await worker.fetch(new Request(portal+assetPath),{...proxyEnv,DSH_FORWARD_HOST:undefined},context)).status,404);
assert.equal((await worker.fetch(new Request(portal+assetPath),{...proxyEnv,DSH_FORWARD_HOST:'code.example.com'},context)).status,404);
const asset=await worker.fetch(new Request(code+assetPath,{headers:{cookie:'CF_Authorization=private','x-dsh-bridge-key':'untrusted'}}),proxyEnv,context);
assert.equal(forwarded.url,code.replace('https','http')+'/plugins/test.js?rev=1');
assert.equal(forwarded.init.headers.get('cookie'),null);
assert.equal(forwarded.init.headers.get('x-dsh-bridge-key'),'secret');
assert.equal(asset.headers.get('set-cookie'),null);
assert.equal(asset.headers.get('location'),code+'/devices/mac1/next');
assert.equal((await worker.fetch(new Request(code+'/devices/mac1/bridge/start',{method:'POST'}),proxyEnv,context)).status,404);
assert.equal((await worker.fetch(new Request(code+'/devices/mac1/rpc',{method:'POST',headers:{origin:forwardOrigin}}),proxyEnv,context)).status,403);
assert.equal((await worker.fetch(new Request(code+'/devices/mac1/',{headers:{upgrade:'websocket',origin:forwardOrigin}}),proxyEnv,context)).status,403);
assert.equal((await worker.fetch(new Request(code+'/devices/mac1/',{headers:{upgrade:'websocket',origin:code}}),proxyEnv,context)).status,101);
assert.equal(forwarded.init.headers.get('x-dsh-bridge-key'),'secret');
assert.equal((await worker.fetch(new Request(code+assetPath),proxyEnv,{})).status,403);
for(const path of ['/','/__portal/chat.js','/api/chat/threads','/api/devices','/api/platform/models','/port-forward/mac1/8080/']){
  assert.equal((await worker.fetch(new Request(code+path),proxyEnv,context)).status,404);
}
for(const path of ['/','/__portal/chat.js','/api/chat/threads','/api/devices','/api/platform/models','/devices/mac1/']){
  assert.equal((await worker.fetch(new Request(forwardOrigin+path),proxyEnv,context)).status,404);
}
const eventPath='/api/devices/mac1/activity/events?sessionId=test&beforeSeq=10';
assert.equal((await worker.fetch(new Request(portal+eventPath,{headers:{'sec-fetch-site':'same-site',origin:forwardOrigin}}),proxyEnv,context)).status,403);
assert.equal((await worker.fetch(new Request(portal+'/__portal/chat.js',{headers:{'sec-fetch-site':'same-site',origin:code}}),proxyEnv,context)).status,403);
assert.equal((await worker.fetch(new Request(portal+eventPath,{headers:{'sec-fetch-site':'same-origin'}}),proxyEnv,context)).status,200);
assert.equal(forwarded.init.headers['x-dsh-bridge-key'],'secret');
assert.equal(forwarded.init.headers.origin,code);
assert.equal(JSON.parse(forwarded.init.body).method,'session/events');
assert.deepEqual(JSON.parse(forwarded.init.body).payload.args.request,{address:{kind:'session',sessionId:'test'},maxMessages:1,beforeSeq:10});
assert.equal((await worker.fetch(new Request(portal+'/api/devices/mac1/activity/events?sessionId=bad%2Fid'),proxyEnv,context)).status,400);
assert.equal((await worker.fetch(new Request(portal+'/api/devices/mac1/activity/execute'),proxyEnv,context)).status,404);
console.log('PASS: separate origins, old links, Portal protection, worker credentials and readonly activity');

const emptyPorts=await worker.fetch(new Request(portal+'/api/port-forward'),{APP_HOST:env.APP_HOST},context);
assert.deepEqual(await emptyPorts.json(),{services:[],unavailable:false,unavailableDevices:[]});

// A partial listing identifies the failing device without dropping the reachable service.
const partialPorts = await worker.fetch(new Request('https://agent.example.com/api/port-forward'), {
  ...env,
  MAC1: {async fetch() { throw Error('offline'); }},
  PC1: {async fetch() { return Response.json([{title:'Preview',port:8766}]); }},
}, context);
const ports = await partialPorts.json();
assert.equal(ports.unavailable,true);
assert.deepEqual(ports.unavailableDevices,['mac1']);
assert.deepEqual(ports.services.map(item => item.device),['pc1']);
