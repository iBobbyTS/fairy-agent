import assert from 'node:assert/strict';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {completionUrl,isSessionBundle,adaptSessionBundle} from '../services/gateway/src/session-deep-link.ts';

const {default:worker}=await import(process.env.DSH_TEST_WORKER
  ?pathToFileURL(resolve(process.env.DSH_TEST_WORKER)).href:'../services/gateway/src/index.ts');
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin='https://notification.example.test';
const code='https://code.example.test';
const access={access:{}};
const moduleId='@deepseek-ai/dsh-client-ui-workspace';
const combo='??'+moduleId+'/client.js&rev=fixture';
assert(isSessionBundle('/plugins/',combo));
assert(isSessionBundle('/plugins/'+moduleId+'/client.js',''));
assert(!isSessionBundle('/plugins/',combo.replace('client.js','client.js.map')));
assert.equal(completionUrl('mac1','../pc1'),'/#code/mac1');

// The fixture implements the exact DSH module seam, not the deep-link logic.
const moduleFixture='window.__ModuleLoader__.load({id:`'+moduleId+'`,factory:()=>{class Navigation{openSession(id){document.body.dataset.session=id}async restoreSelection(workspaces,sessions){const saved="last-opened";this.openSession(saved)}}return Navigation}});';
const drift=moduleFixture.replace('async restoreSelection','async renamedRestore');
assert.equal(adaptSessionBundle(drift),drift);
assert.equal(adaptSessionBundle(moduleFixture+moduleFixture),moduleFixture+moduleFixture);
const frameFixture='<!doctype html><head><base href="./"></head><body><main>DSH conversation</main><script>window.__ModuleLoader__={load({factory}){const Navigation=factory();new Navigation().restoreSelection({archivedSessionIds:["archived"]},{byId:{first:{},second:{},archived:{}}})}};</script><script src="plugins/'+combo+'"></script></body>';
let pc='connector_offline';
const bridge=id=>({async fetch(value){
  const path=new URL(value).pathname;
  if(path==='/bridge/status')return Response.json({ok:true,profile:'desktop',state:id==='pc1'?pc:'ready'});
  if(path==='/')return new Response(frameFixture,{headers:{'content-type':'text/html'}});
  if(path==='/plugins/')return new Response(moduleFixture,{headers:{'content-type':'text/javascript',etag:'stale'}});
  return new Response(null,{status:404});
}});
const env={APP_HOST:'notification.example.test',DSH_DEVICE_HOST:'code.example.test',DSH_FORWARD_HOST:'forward.example.test',MAC1:bridge('mac1'),PC1:bridge('pc1'),BRIDGE_KEY_MAC1:'fixture',BRIDGE_KEY_PC1:'fixture'};

// Run the Worker-served service worker's push and click handlers in both branches.
const app=new URL(completionUrl('mac1','first'),origin).href;
const sw=await worker.fetch(new Request(origin+'/sw.js'),env,access);
const events=new Map(),actions=[];
let notification,client;
const navigator = {language: 'en-US'};
vm.runInNewContext(await sw.text(),{URL,self:{navigator,location:{origin},addEventListener:(name,fn)=>events.set(name,fn),registration:{showNotification:async(title,options)=>{notification={...options,close(){}}}},clients:{matchAll:async()=>client?[client]:[],openWindow:async href=>actions.push(['open',href])}}});
async function dispatch(name,event){let promise;events.get(name)({...event,waitUntil:p=>{promise=p}});await promise}
await dispatch('push',{data:{json:()=>({notification:{navigate:app}})}});
assert.equal(notification.body,'New task notification');
await dispatch('notificationclick',{notification});assert.deepEqual(actions.pop(),['open',app]);
client={url:origin+'/#code/mac1',navigate:async href=>actions.push(['navigate',href]),focus:async()=>actions.push(['focus'])};
navigator.language='zh-CN';
await dispatch('push',{data:{json:()=>({notification:{navigate:app}})}});
assert.equal(notification.body,'有新的任务通知');
await dispatch('notificationclick',{notification});assert.deepEqual(actions.splice(0),[['navigate',app],['focus']]);

const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'en-US'});
  page.setDefaultTimeout(8000);
  await page.clock.install();
  await page.route(url=>url.origin===origin||url.origin===code,async route=>{
    const response=await worker.fetch(new Request(route.request().url()),env,access);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
  });
  const expect=async(device,session)=>{
    await page.frameLocator('#frame').locator('body[data-session="'+session+'"]').waitFor();
    assert.equal(new URL(page.url()).hash,'#code/'+device);
    assert.equal(new URL(await page.locator('#frame').getAttribute('src')).origin,code);
    assert.equal(new URL(await page.locator('#frame').getAttribute('src')).pathname,'/devices/'+device+'/');
  };
  await page.goto(app);await expect('mac1','first');
  await page.goto(origin+completionUrl('mac1','second'));await expect('mac1','second');
  await page.frames()[1].evaluate(()=>{document.body.dataset.session='manually-changed'});
  await page.goto(origin+completionUrl('mac1','second'));await expect('mac1','second');
  await page.goto(origin+completionUrl('pc1','first'));
  assert(await page.locator('#pane-frame').isHidden());
  assert.equal(new URL(page.url()).hash,'#code/pc1/first');
  pc='ready';await page.clock.fastForward(30_000);await expect('pc1','first');
  await page.goto(origin+completionUrl('pc1','missing'));await expect('pc1','last-opened');
  await page.goto(origin+completionUrl('pc1','archived'));await expect('pc1','last-opened');
  await page.goto(origin+'/#code/mac1/%2Fbad');await page.frameLocator('#frame').locator('body[data-session="last-opened"]').waitFor();
  assert.equal(await page.locator('#frame').getAttribute('src'),code+'/devices/mac1/');
  await page.getByRole('button',{name:'Back to computers'}).click();assert.equal(new URL(page.url()).hash,'#code');
  assert.equal(await page.locator('#frame').getAttribute('src'),null);
  console.log('PASS: notification click cold/warm, exact session, repeated tap, offline recovery by polling, missing/archived fallback, invalid link and back');
}finally{await browser.close()}
