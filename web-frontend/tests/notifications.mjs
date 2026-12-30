import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createECDH,randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import ece from 'http_ece';
import {dshFixture} from './dsh-fixtures.mjs';
import {Notifications,validSubscription} from '../services/gateway/src/notifications.ts';
import {serviceWorker} from '../services/gateway/src/portal-service-worker.ts';
import worker from '../services/gateway/src/index.ts';
const {installNotifications,endKind,isMain}=await import(pathToFileURL(dshFixture('integrations/dsh/plugin/notifications.js')).href);
const temp=await mkdtemp(join(tmpdir(),'dsh-notifications-'));
const file=join(temp,'notifications.json'),viewsFile=join(temp,'views.json');
const handlers=new Map(),routes=new Map(),cleanup=[];
const main={id:'main',header:{cwd:'/test'}},other={id:'other',header:{cwd:'/test'}},fork={id:'fork',header:{cwd:'/test',parent:'main'}},subagent={id:'sub',header:{cwd:'/test',origin:'subagent'}};
const sessions=new Map([main,other,fork,subagent].map(s=>[s.id,s]));
const agents=new Map([...sessions].map(([id])=>[id,{inbox:{nextTurn:[],nextStep:[]}}]));
const titles={main:'重构推送样式',other:'另一个会话',fork:'分叉会话'};let titleService=true;
const ctx={sessions,agents,get:name=>name==='sessionTitle'&&titleService?{get:s=>({title:titles[s.id]??'未命名会话'})}:undefined,webServer:{register(record){routes.set(record.path,record.handler)}},on(name,fn){handlers.set(name,fn)},effect(fn){cleanup.push(fn())}};
const host=installNotifications(ctx,file,viewsFile);
const end=(s,seq,reason)=>handlers.get('session/event')(s,{type:'turn/end',seq,data:{reason}});
async function viewCall(body,remoteAddress='127.0.0.1',hostHeader='127.0.0.1:39391'){
  const req=Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method='POST';req.headers={'content-type':'application/json',host:hostHeader};req.socket={remoteAddress};
  let result={};
  const res={writeHead(status,headers){result={status,headers}},end(body){result.body=String(body)}};
  await routes.get('/api/dsh-cf-notifications/view')(req,res);
  return {status:result.status,json:JSON.parse(result.body)};
}
try{
assert(isMain(fork));assert(!isMain(subagent));
assert.equal(endKind({kind:'aborted',reason:{kind:'user'}}),null);
end(main,1,{kind:'completed'});end(main,1,{kind:'completed'});
end(fork,1,{kind:'completed'});end(subagent,1,{kind:'completed'});
end(main,2,{kind:'aborted',reason:{kind:'user'}});
agents.get('main').inbox.nextTurn=[{source:{kind:'user'}}];end(main,3,{kind:'completed'});agents.get('main').inbox.nextTurn=[];
handlers.get('api-session/error')('main');end(main,4,{kind:'error'});
await delay(150);await host.flush();
let events=JSON.parse(await readFile(file));assert.deepEqual(events.map(e=>e.kind),['completed','completed','failed']);
// Every event carries the project folder and sidebar title, but never the path.
assert(events.every(e=>e.project==='test'&&e.name.length>0));assert(!JSON.stringify(events).includes('/test'));
// Automatic approvals and immediately answered questions never notify.
await handlers.get('approval/request')({agent:{session:main}},async()=> 'allowed-once');
await handlers.get('user-questions/request')({agent:{session:main}},async()=> 'answer');
const wait=()=>delay(850);
await handlers.get('approval/request')({agent:{session:main}},wait);
await handlers.get('user-questions/request')({agent:{session:main}},wait);
await handlers.get('user-questions/request')({agent:{session:subagent}},wait);
const abort=new AbortController();const promise=handlers.get('approval/request')({agent:{session:main},signal:abort.signal},()=>delay(850));abort.abort();await promise;
await host.flush();events=JSON.parse(await readFile(file));assert.deepEqual(events.map(e=>e.kind),['completed','completed','failed','approval','question']);
assert(!JSON.stringify(events).includes('/test'));
// On-screen suppression: a UI viewing a session keeps that session's completion
// quiet (desktop window or phone frame alike), while every other event kind and
// every other session still notifies.
assert.equal((await viewCall({client:'desk',sessionId:'main'})).status,200);
assert.equal((await viewCall({client:'spoof',sessionId:'main'},'203.0.113.9')).status,403);
assert.equal((await viewCall({client:'spoof',sessionId:'main'},'127.0.0.1','agent.ibobby.app')).status,403);
assert.equal((await viewCall({client:'phone',sessionId:'fork'},'::1')).status,200);
assert.equal((await viewCall({client:'phone2',sessionId:'fork'},'::ffff:127.0.0.1')).status,200);
await host.flush();
assert.deepEqual(Object.keys(JSON.parse(await readFile(viewsFile))).sort(),['fork','main']);
end(main,5,{kind:'completed'});end(other,5,{kind:'completed'});
await handlers.get('user-questions/request')({agent:{session:main}},wait);
await host.flush();events=JSON.parse(await readFile(file));
assert(!events.some(e=>e.id==='main:end:5'),'viewed session completion is not spooled');
assert(events.some(e=>e.id==='other:end:5'),'another session completing still notifies');
assert.deepEqual(events.slice(-2).map(e=>e.kind),['completed','question'],'viewed session questions still notify');
assert.equal((await viewCall({client:'desk',sessionId:null})).status,200);
await host.flush();
assert.deepEqual(Object.keys(JSON.parse(await readFile(viewsFile))),['fork']);
end(main,6,{kind:'completed'});
await host.flush();events=JSON.parse(await readFile(file));
assert(events.some(e=>e.id==='main:end:6'),'a session nobody views notifies again');
// Without a sessionTitle service the name is simply empty; the project survives.
titleService=false;end(other,7,{kind:'completed'});await host.flush();events=JSON.parse(await readFile(file));
const bare=events[events.length-1];assert.equal(bare.id,'other:end:7');assert.equal(bare.project,'test');assert.equal(bare.name,'');
console.log('PASS: Host live-only triggers / fork vs subagent / queued work / stop / auto approval / abort / duplicate failure / on-screen completion suppression / project+title context');

class Storage{
 data=new Map();alarm=null;
 async get(k){return structuredClone(this.data.get(k))}
 async put(k,v){this.data.set(k,structuredClone(v))}
 async delete(k){for(const x of Array.isArray(k)?k:[k])this.data.delete(x)}
 async list({prefix='',limit=Infinity}={}){return new Map([...this.data].filter(([k])=>k.startsWith(prefix)).slice(0,limit).map(([k,v])=>[k,structuredClone(v)]))}
 async transaction(fn){return fn(this)}
 async getAlarm(){return this.alarm}
 async setAlarm(t){this.alarm=t}
 async deleteAlarm(){this.alarm=null}
}
const dh=createECDH('prime256v1');dh.generateKeys();const auth=randomBytes(16);
const subscription={endpoint:'https://web.push.apple.com/test-fixture',keys:{p256dh:dh.getPublicKey().toString('base64url'),auth:auth.toString('base64url')}};
assert(validSubscription(subscription));assert(!validSubscription({...subscription,endpoint:'http://127.0.0.1/secrets'}));assert(!validSubscription({...subscription,endpoint:'https://evil.example/'}));
const store=new Storage(),now=Date.now();let spool=[],open=[],fail=false,sends=[];
const env={APP_HOST:'agent.example.com',MAC1:{async fetch(url,opts){assert.equal(opts.headers['x-dsh-bridge-key'],'fixture');return Response.json({ok:true,events:spool,openSessions:open})}},BRIDGE_KEY_MAC1:'fixture'};
const box=new Notifications({storage:store},env);
const call=(path,language)=>box.fetch(new Request('https://box/'+path,{method:path==='key'?'GET':'POST',...(path==='key'?{}:{body:JSON.stringify({subscription,language})})}));
const key=(await (await call('key')).json()).publicKey;assert.equal(key.length,87);assert.equal((await (await call('key')).json()).publicKey,key);
assert.equal((await call('subscribe')).status,200);
// Verify real VAPID signing and payload encryption, without contacting a push service.
const savedFetch=globalThis.fetch;
globalThis.fetch=async(url,opts)=>{
 assert.equal(opts.redirect,'manual','Cloudflare edge fetch only accepts follow/manual; never forward push credentials to redirects');
 assert.equal(url,subscription.endpoint);assert.match(opts.headers.Authorization||opts.headers.authorization,/vapid /);
 const clear=ece.decrypt(Buffer.from(opts.body),{version:'aes128gcm',privateKey:dh,authSecret:auth});
 const payload=JSON.parse(clear);assert.equal(payload.web_push,8030);assert.equal(payload.notification.navigate,'https://agent.example.com'+(payload.tag==='completion'?'/#code/mac1/main':'/#code'));
 return new Response(null,{status:201});
};
try{await box.send(subscription,{title:'done',body:'done',tag:'completion',url:'/#code/mac1/main'});assert.equal((await call('test')).status,200)}finally{globalThis.fetch=savedFetch}
box.send=async(sub,data)=>{sends.push(data);return new Response(null,{status:fail?503:201})};
const invalid={id:'malformed',sessionId:'main',time:Date.now()+1,kind:'completed'};
for(const [sessions,context] of [[undefined,{project:'',name:''}],[[],{project:''}],[[],{name:''}]]){
  open=sessions;spool=[{...invalid,...context}];await box.alarm();
  assert.equal(sends.length,0);assert.equal(await store.get('seen:mac1:malformed'),undefined);
}
spool=[{id:'old',sessionId:'main',time:now-10000,kind:'completed',project:'',name:''},...['completed','question','approval','failed'].map((kind,i)=>({id:'e'+i,sessionId:'main',time:Date.now()+1,kind,project:'myrepo',name:'修复推送'}))];
await box.alarm();assert.equal(sends.length,4);await box.alarm();assert.equal(sends.length,4);
assert.deepEqual(sends.map(s=>s.url),['/#code/mac1/main','/#code/mac1','/#code/mac1','/#code/mac1']);
assert.deepEqual(sends.map(s=>[s.title,s.body]),[
  ['Mac 1 · myrepo','修复推送 · 任务完成'],
  ['Mac 1 · myrepo','修复推送 · 需要回答问题'],
  ['Mac 1 · myrepo','修复推送 · 需要权限审批'],
  ['Mac 1 · myrepo','修复推送 · 任务失败']]);
spool.push({id:'retry',sessionId:'main',time:Date.now()+1,kind:'failed',project:'',name:''});fail=true;await box.alarm();assert.equal((await store.list({prefix:'job:'})).size,1);
fail=false;await box.alarm();assert.equal((await store.list({prefix:'job:'})).size,0);
// Empty titles and project names use the localized kind and fixed body.
assert.deepEqual([sends[5].title,sends[5].body],['Mac 1 · 任务失败','请打开 DSH 查看失败详情']);
// An on-screen completion creates no job at all and never turns into a late push.
open=['main'];spool.push({id:'e4',sessionId:'main',time:Date.now()+1,kind:'completed',project:'',name:''});
await box.alarm();assert.equal(sends.length,6);await box.alarm();assert.equal(sends.length,6);
open=[];await box.alarm();assert.equal(sends.length,6,'a suppressed completion stays seen after the view closes');
// Another session completing while main is on screen still pushes.
open=['main'];spool.push({id:'e5',sessionId:'side',time:Date.now()+1,kind:'completed',project:'side-repo',name:'旁路任务'});
await box.alarm();assert.equal(sends.length,7);
assert.deepEqual([sends[6].title,sends[6].body],['Mac 1 · side-repo','旁路任务 · 任务完成']);
// A queued completion is dropped instead of pushed once its session is on screen.
spool.push({id:'e6',sessionId:'late',time:Date.now()+1,kind:'completed',project:'',name:''});open=[];fail=true;
await box.alarm();assert.equal(sends.length,8);assert.equal((await store.list({prefix:'job:'})).size,1);
open=['late'];fail=false;await box.alarm();assert.equal((await store.list({prefix:'job:'})).size,0);assert.equal(sends.length,8,'on-screen job is dropped, not pushed');
// Durable reconstruction preserves keys and dedup state.
const restored=new Notifications({storage:store},env);restored.send=box.send;await restored.alarm();assert.equal(sends.length,8);assert.equal((await restored.keys()).publicKey,key);
const beforeLanguage=[...(await store.list({prefix:'sub:'})).values()][0];
assert.equal((await call('language','fr')).status,400);
assert.equal((await call('language','en')).status,200);
const afterLanguage=[...(await store.list({prefix:'sub:'})).values()][0];
assert.deepEqual(afterLanguage,{...beforeLanguage,language:'en'});
assert.equal((await call('test')).status,200);
assert.deepEqual([sends[8].title,sends[8].body],['Fairy notifications enabled','Background notification test']);
spool.push({id:'english',sessionId:'side',time:Date.now()+1,kind:'completed',project:'',name:'旁路任务'});
await restored.alarm();
assert.deepEqual([sends[9].title,sends[9].body],['Mac 1 · Task completed','旁路任务 · Task completed']);
await call('unsubscribe');await box.alarm();assert.equal((await store.list({prefix:'sub:'})).size,0);
assert.equal((await call('language','en')).status,404);
// Exercise the actual alarm across object eviction, with a deterministic clock and no external push.
const realNow=Date.now;
let clock=realNow();
Date.now=()=>clock;
try{
  const mailbox=new Storage();
  let reachable=true, pushStatus=201, events=[];
  const bridge={async fetch(){return reachable?Response.json({ok:true,events,openSessions:[]}):new Response(null,{status:503});}};
  const bindings={...env,MAC1:bridge,PC1:{async fetch(){return new Response(null,{status:503});}},BRIDGE_KEY_PC1:'other'};
  const create=()=>new Notifications({storage:mailbox},bindings);
  const change=path=>create().fetch(new Request('https://box/'+path,{method:'POST',body:JSON.stringify({subscription})}));
  const poll=async delay=>{
    assert.ok(mailbox.alarm>clock);
    clock=mailbox.alarm;
    const next=create();
    next.send=async()=>new Response(null,{status:pushStatus});
    await next.alarm();
    assert.equal(mailbox.alarm,delay===null?null:clock+delay);
  };
  await change('subscribe');
  assert.equal(mailbox.alarm,clock+1000);
  events=[{id:'mail',sessionId:'main',time:clock,kind:'completed',project:'',name:''}];
  for(const delay of [3000,6000,12000,15000,15000])await poll(delay);
  reachable=false;
  for(const delay of [15000,30000,60000,120000,120000])await poll(delay);
  await change('subscribe');
  assert.equal(mailbox.alarm,clock+120000,'re-registering the same endpoint does not reset backoff');
  reachable=true;
  events.push({id:'after-outage',sessionId:'main',time:clock,kind:'question',project:'',name:''});
  await poll(3000);
  pushStatus=503;
  events.push({id:'retry-me',sessionId:'main',time:clock,kind:'question',project:'',name:''});
  await poll(15000);
  await poll(30000);
  pushStatus=201;
  await poll(3000);
  await change('unsubscribe');
  assert.equal(mailbox.alarm,null);
  assert.equal(await mailbox.get('poll'),undefined);
  await change('subscribe');
  pushStatus=410;
  events.push({id:'expired',sessionId:'main',time:clock,kind:'question',project:'',name:''});
  await poll(null);
}finally{Date.now=realNow;}
console.log('PASS: adaptive device alarm / persisted bounded backoff / recovery / cancellation and expiration');
const requests=[];const namespace={idFromName:name=>name,get:()=>({fetch:(...args)=>{requests.push(args);return Response.json({ok:true})}})};
const apiEnv={NOTIFICATIONS:namespace,APP_HOST:'agent.example.com'};
assert.equal((await worker.fetch(new Request('https://agent.example.com/api/notifications/key'),apiEnv,{})).status,403);
assert.equal((await worker.fetch(new Request('https://agent.example.com/api/notifications/subscribe',{method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},body:'{}'}),apiEnv,{access:{}})).status,403);
assert.equal((await worker.fetch(new Request('https://agent.example.com/api/notifications/subscribe',{method:'POST',headers:{origin:'https://agent.example.com','content-type':'application/json'},body:JSON.stringify({subscription})}),apiEnv,{access:{}})).status,200);
assert.equal(requests.length,1);
assert.match(serviceWorker,/notificationclick/);
console.log('PASS: persistent subscription/key / actual VAPID and encrypted payload / four event delivery / initial baseline / dedup / retry / context title+body with empty names / unsubscribe / on-screen push suppression / Access and CSRF');
}finally{for(const fn of cleanup)fn?.();await rm(temp,{recursive:true,force:true})}
