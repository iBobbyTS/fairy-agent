import assert from 'node:assert/strict';
import http from 'node:http';
import {createECDH,randomBytes} from 'node:crypto';
import worker from '../services/gateway/src/index.ts';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const dh=createECDH('prime256v1');dh.generateKeys();const sub={endpoint:'https://web.push.apple.com/browser-fixture',keys:{p256dh:dh.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}};
let subscribed=false,tests=0,language;
const namespace={idFromName:x=>x,get:()=>({async fetch(url,options){
 const path=new URL(url).pathname;
 if(path==='/key')return Response.json({publicKey:sub.keys.p256dh});
 const body=JSON.parse(options.body);
 assert.deepEqual(body.subscription,sub);
 if(path==='/subscribe'){subscribed=true;language=body.language}
 if(path==='/language'){assert(subscribed);language=body.language}
 if(path==='/unsubscribe')subscribed=false;
 if(path==='/test'){assert(subscribed);tests++}
 return Response.json({ok:true});
}})};
const env={APP_HOST:'localhost',NOTIFICATIONS:namespace};
const server=http.createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 const r=await worker.fetch(new Request('http://localhost:'+server.address().port+req.url,{method:req.method,headers:req.headers,...(body?{body}:{} )}),env,{access:{}});
 res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
try{
 const ctx=await browser.newContext({viewport:{width:390,height:844},locale:'zh-CN',isMobile:true,hasTouch:true});
 await ctx.addInitScript(({sub})=>{
 let existing=false;
 let permission='default';
 const object={toJSON:()=>sub,unsubscribe:async()=>{existing=false;return true}};
 PushManager.prototype.getSubscription=async()=>{
  window.subscriptionChecks=(window.subscriptionChecks||0)+1;
  return existing?object:null;
 };
 PushManager.prototype.subscribe=async()=>{existing=true;return object};
 // Keep the permission read on re-entry in sync with the simulated prompt.
 Object.defineProperty(Notification,'permission',{get:()=>permission});
 Notification.requestPermission=async()=>{
  window.permissionTaps=(window.permissionTaps||0)+1;
  permission='granted';
  return permission;
 };
 },{sub});
 const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://localhost:'+server.address().port+'/#code');
 assert.equal(await page.getByRole('switch',{name:'启用通知',exact:true}).count(),0);
 await page.getByRole('tab',{name:'更多',exact:true}).click();
 await page.getByRole('link',{name:'设置',exact:true}).click();
 await page.getByRole('link',{name:'通知',exact:true}).click();
 await page.getByRole('heading',{name:'设置 · 通知',exact:true}).waitFor();
 await page.waitForFunction(()=>!document.querySelector('#notifications-enable').disabled);
 assert.equal(await page.evaluate(()=>window.permissionTaps||0),0);
 const toggle=page.getByRole('switch',{name:'启用通知',exact:true});
 assert.equal(await toggle.getAttribute('aria-checked'),'false');
 await toggle.click();
 await page.getByRole('switch',{name:'启用通知',checked:true}).waitFor();assert(subscribed);assert.equal(language,'zh-CN');
 assert.equal(await page.evaluate(()=>window.permissionTaps),1);
 assert(await page.evaluate(()=>!!navigator.serviceWorker.controller));
 await page.getByRole('button',{name:'测试通知',exact:true}).click();await page.getByRole('status').filter({hasText:'测试通知已发送'}).waitFor();assert.equal(tests,1);
 await page.screenshot({path:'.agent-work/notifications/phone.png'});
 await page.getByRole('link',{name:'返回设置',exact:true}).click();
 await page.getByRole('link',{name:'通用',exact:true}).click();
 const locale=page.getByRole('combobox');
 const english=page.waitForResponse(response=>response.url().endsWith('/api/notifications/language'));
 await locale.selectOption('en');
 assert.equal((await english).status(),200);assert.equal(language,'en');
 const chinese=page.waitForResponse(response=>response.url().endsWith('/api/notifications/language'));
 await locale.selectOption('system');
 assert.equal((await chinese).status(),200);assert.equal(language,'zh-CN');assert(subscribed);
 await page.getByRole('link',{name:'返回设置',exact:true}).click();
 await page.getByRole('link',{name:'通知',exact:true}).click();
 await toggle.waitFor();
 await page.waitForFunction(()=>!document.querySelector('#notifications-enable').disabled);
 await toggle.click();await page.getByRole('switch',{name:'启用通知',checked:false}).waitFor();await page.getByRole('status').filter({hasText:'通知已关闭'}).waitFor();assert(!subscribed);assert.deepEqual(errors,[]);
 await page.getByRole('link',{name:'返回设置',exact:true}).click();
 await page.getByRole('link',{name:'通知',exact:true}).waitFor();
 const checks=await page.evaluate(()=>window.subscriptionChecks);
 await page.getByRole('link',{name:'通知',exact:true}).click();
 await page.waitForFunction(count=>window.subscriptionChecks>count,checks);
 await page.getByRole('status').filter({hasText:'仅主任务通知'}).waitFor();
 // iPhone Safari tab cannot enable; installing to the Home Screen is explained.
 const ios=await browser.newContext({viewport:{width:390,height:844},locale:'zh-CN',userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27 Mobile Safari/604.1'});
 const tab=await ios.newPage();await tab.goto('http://localhost:'+server.address().port+'/#settings/notifications');assert(await tab.getByRole('switch',{name:'启用通知',exact:true}).isDisabled());assert.match(await tab.getByRole('status').textContent(),/主屏幕/);
 console.log('PASS: real service-worker registration / permission only on tap / subscribe / test / disable / phone layout / Safari install guidance');
}finally{await browser.close();server.close()}
