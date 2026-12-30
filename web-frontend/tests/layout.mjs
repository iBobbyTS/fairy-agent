// Mobile journey, task metadata and fixed-chrome browser regressions.
import assert from 'node:assert/strict';
import worker from '../services/gateway/src/index.ts';
import {dshFixture} from './dsh-fixtures.mjs';
const registryClient=dshFixture('integrations/dsh/plugin/client.js');
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
const origin='https://shell.example.test',code='https://code.example.test',forward='https://forward.example.test',completion=Date.now()-10000;
const fixture=`<!doctype html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}main{height:2400px;background:linear-gradient(#222,#888)}footer{position:fixed;bottom:0}textarea{font-size:16px}[data-composer-dock]{height:26px}</style></head><body>
<main>DSH framed content</main><footer>
<div data-composer-card>
  <div id="attachment"></div><input type="file" accept="image/*" aria-label="Attach image"
    onchange="document.querySelector('#attachment').textContent = this.files[0]?.name ?? ''" hidden>
  <textarea data-composer-input aria-label="Message"></textarea><button type="button">Send</button>
</div>
<div data-composer-dock>Turns · Tokens · Context</div>
</footer>
<script>window.__ModuleLoader__={load({factory}){factory().apply({effect(start){window.disposeFixturePlugin=start()}})}};</script>
<script src="/fixture-registry-client.js"></script></body>`;
const bridge=state=>({async fetch(url){
  if(new URL(url).pathname==='/')return new Response(fixture,{headers:{'content-type':'text/html','content-security-policy':"style-src 'unsafe-inline'; frame-ancestors 'self'"}});
  return Response.json({ok:true,profile:'desktop',state});
}});
const env={APP_HOST:'shell.example.test',DSH_DEVICE_HOST:'code.example.test',DSH_FORWARD_HOST:'forward.example.test',
  MAC1:bridge('ready'),PC1:bridge('connector_offline'),BRIDGE_KEY_MAC1:'fixture',BRIDGE_KEY_PC1:'fixture'};
const response=await worker.fetch(new Request(origin),env,{access:{aud:'fixture'}}),html=await response.text(),headers=Object.fromEntries(response.headers);
const errors=[],seen=[];let frameLoads=0,listReads=0,eventReads=0,pcState='connector_offline',macRestartStatus='legacy_plugin',forwardTitle='Local WebUI';
async function settle(p){await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))}
async function viewport(p,values,event='resize'){await p.evaluate(({values,event})=>{Object.assign(visualViewport,values);visualViewport.dispatchEvent(new Event(event))},{values,event});await settle(p)}
async function geometry(p){return p.evaluate(()=>{const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height}};return {shell:rect('.shell'),top:rect('.device-detail-bar'),tabs:rect('.tabbar'),frame:rect('#frame'),scrollY,scrollX}})}
async function drag(client,x,y,dy){await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});for(let i=1;i<=6;i++)await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y+dy*i/6}]});await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})}
try{
const ctx=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'en-US'});ctx.setDefaultTimeout(10000);
await ctx.addInitScript(()=>{const vv=new EventTarget();Object.assign(vv,{height:844,width:390,offsetTop:0,scale:1});Object.defineProperty(window,'visualViewport',{value:vv})});
await ctx.route(url=>[origin,code,forward].includes(url.origin),async route=>{const request=route.request(),url=new URL(request.url()),path=url.pathname;seen.push(path);
if(path==='/fixture-registry-client.js')return route.fulfill({contentType:'text/javascript',path:registryClient});
if(path==='/api/port-forward')return route.fulfill({json:{services:[{device:'pc1',title:forwardTitle,port:8766,url:forward+'/port-forward/pc1/8766/'}],unavailable:false,unavailableDevices:[]}});
if(path==='/dsh-port-scope.js'||path==='/__portal/shell.js'||path.startsWith('/__portal/chunks/')){
  const result=await worker.fetch(new Request(url),env,{access:{aud:'fixture'}});
  return route.fulfill({status:result.status,headers:Object.fromEntries(result.headers),body:await result.text()});
}
if(path==='/port-forward/pc1/8766/')return route.fulfill({contentType:'text/html',body:'<script src="/dsh-port-scope.js" data-prefix="/port-forward/pc1/8766"></script><h1>Forwarded full page</h1><script>const image=new Image();image.src="/real-imagery.svg";document.body.append(image);</script>'});
if(path==='/port-forward/pc1/8766/real-imagery.svg')return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'});
if(request.method()==='POST'&&['/cdn-cgi/rum?probe=1','/cdn-cgi?probe=2','/cdn-cgi/image/test','/port-forward/pc1/8766/cdn-cgi-app','/port-forward/pc1/8766/cdn-cgi/rum'].includes(path+new URL(request.url()).search))return route.fulfill({status:204});
if(path==='/api/devices')return route.fulfill({json:[{id:'mac1',state:'ready',restartStatus:macRestartStatus},{id:'pc1',state:pcState}]});
if(path.endsWith('/activity/list')){listReads++;return route.fulfill({json:{result:{ok:true,value:{items:[{sessionId:'a',running:true,updatedAt:completion,cwd:'/projects/fixture',projections:{asOfSeq:20,values:{title:'Running fixture session'}}},{sessionId:'b',running:false,projections:{asOfSeq:30}},{sessionId:'blank',blank:true,running:false,projections:{asOfSeq:0}}]}}}})}
if(path.endsWith('/activity/events')){eventReads++;const isA=url.searchParams.get('sessionId')==='a';if(isA&&!url.searchParams.has('beforeSeq'))return route.fulfill({json:{result:{ok:true,value:{records:[{type:'event',event:{type:'turn/start',seq:15,time:completion+1000,data:{turn:2}}}],hasMore:true,cursor:20}}}});return route.fulfill({json:{result:{ok:true,value:{records:[{type:'event',event:{type:'turn/end',seq:10,time:isA?completion-5000:completion,data:{reason:{kind:'completed'}}}}],hasMore:false,cursor:30}}}})}
if(path==='/api/devices/pc1/start'){pcState='ready';return route.fulfill({status:202,json:{ok:true}})}
if((path==='/devices/mac1/'||path==='/devices/pc1/')&&url.origin===code){
  frameLoads++;
  const result=await worker.fetch(new Request(url),env,{access:{aud:'fixture'}});
  return route.fulfill({status:result.status,headers:Object.fromEntries(result.headers),body:await result.text()});
}
return route.fulfill({status:200,headers,body:html})});
const blocked=await ctx.newPage();
await blocked.addInitScript(()=>localStorage.setItem('fairy.code.connection','direct'));
await blocked.goto(origin);
await blocked.getByRole('button',{name:'LAN',exact:true}).waitFor();
assert.equal(seen.some(path=>path.startsWith('/api/')),false);
assert.equal(await blocked.evaluate(()=>localStorage.getItem('fairy.code.connection')),'direct');
await blocked.evaluate(()=>{Storage.prototype.setItem=()=>{throw Error('storage disabled')};});
await blocked.getByRole('button',{name:'LAN',exact:true}).click();
await blocked.getByText(/Browser storage unavailable/).waitFor();
assert.equal(seen.some(path=>path.startsWith('/api/')),false);
await blocked.evaluate(()=>localStorage.removeItem('fairy.code.connection'));
await blocked.addInitScript(()=>{Storage.prototype.getItem=()=>{throw Error('storage disabled')};});
await blocked.reload();
await blocked.getByText(/Browser storage unavailable/).waitFor();
assert.equal(seen.some(path=>path.startsWith('/api/')),false);
await blocked.evaluate(()=>localStorage.removeItem('fairy.code.connection'));
await blocked.close();
const p=await ctx.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(origin);
assert.equal(await p.title(),'Code · Fairy');
await p.locator('[data-device="mac1"] .list-row-subtitle').filter({hasText:'1 task running'}).waitFor();
await p.waitForFunction(()=>!!document.querySelector('[data-device="mac1"] time')?.dateTime);
assert.equal(await p.locator('[data-device="mac1"] time').getAttribute('datetime'),new Date(completion).toISOString());
assert.equal(frameLoads,0,'list must not preload an iframe');assert.equal(eventReads,3);
assert(await p.locator('[data-device="mac1"] .dot.online').isVisible());assert(await p.locator('[data-device="pc1"] .dot.offline').isVisible());assert.equal(await p.locator('[data-device="pc1"] .list-row-subtitle').textContent(),'Task status unknown');
assert(await p.locator('.tabbar').isVisible());
const headerButtons=p.locator('.device-detail-bar:visible button');
const codeTab=p.getByRole('tab',{name:'Code',exact:true});
const ambientTab=p.getByRole('tab',{name:'Ambient',exact:true});
const moreTab=p.getByRole('tab',{name:'More',exact:true});
// A phone reaches Port Forward and Settings through More, which stays selected on both.
const openFromMore=async name=>{await moreTab.click();await p.locator('[data-view=more]').getByRole('link',{name,exact:true}).click()};
assert.equal(await headerButtons.count(),0);
const restartNotice=p.locator('[data-device="mac1"] .restart-notice');
await restartNotice.getByText('DSH plugin needs an update').waitFor();
assert(await p.locator('[data-device="pc1"] .restart-notice').isHidden());
macRestartStatus=null;
await ambientTab.click();
assert.equal(await headerButtons.count(),0);
await codeTab.click();
await restartNotice.waitFor({state:'hidden'});
const home=await geometry(p);assert.equal(home.shell.top,0);assert.equal(home.tabs.bottom,844);
const session=p.getByRole('button',{name:/^Running fixture session/});
await session.getByText('fixture · Mac 1').waitFor();
await session.click();
await p.frameLocator('#frame').getByRole('textbox').waitFor();
assert.equal(await p.locator('#frame').getAttribute('src'),code+'/devices/mac1/?dshSession=a');
assert.equal(await p.locator('#title').textContent(),'Running fixture session');
assert(await p.locator('.tabbar').isHidden());
await p.getByRole('button',{name:'Back to computers'}).click();
const client=await ctx.newCDPSession(p);
for(const tab of ['chat','code','ambient','more']){await p.getByRole('tab',{name:{chat:'Chat',code:'Code',ambient:'Ambient',more:'More'}[tab],exact:true}).click();const fixed=await geometry(p);for(const y of [fixed.tabs.top+20,20]){await drag(client,195,y,-80);await drag(client,195,y,80);await settle(p)}assert.deepEqual(await geometry(p),fixed,tab+': chrome moved')}
await p.getByRole('tab',{name:'Code',exact:true}).click();await p.waitForFunction(()=>document.querySelector('[data-device="mac1"] time').dateTime);assert.equal(eventReads,3,'unchanged sequences must reuse completion cache');await p.locator('[data-device="mac1"]').click();await p.frameLocator('#frame').getByRole('textbox').waitFor();
assert.equal(new URL(p.url()).hash,'#code/mac1');assert(await p.locator('.tabbar').isHidden());assert.equal(await p.locator('#title').textContent(),'Mac 1');assert(await p.getByRole('button',{name:'Back to computers'}).isVisible());
await p.getByRole('button',{name:'Back to computers'}).click();
await p.getByRole('tablist').waitFor();
// The bar names four pages. More lists the rest, opens each one, and stays selected while one is open.
assert.deepEqual(await p.getByRole('tab').allTextContents(),['Chat','Code','Ambient','More']);
assert.equal(await moreTab.getAttribute('aria-selected'),'false');
await moreTab.click();
await p.locator('[data-view=more]').waitFor();
assert.deepEqual(await p.locator('[data-view=more] a').evaluateAll(links=>links.map(link=>[link.textContent.trim(),link.getAttribute('href')])),
  [['Artifacts','#artifacts'],['Port Forward','#port-forward'],['Connectors','#connectors'],['Settings','#settings']]);
await openFromMore('Port Forward');
assert.equal(await headerButtons.count(),0);
await p.getByRole('link',{name:'Local WebUI Port 8766 · PC 1'}).waitFor();
assert.equal(await moreTab.getAttribute('aria-selected'),'true');
await openFromMore('Settings');
assert.equal(await headerButtons.count(),0);
await p.locator('[data-view=settings]').waitFor();
assert.equal(await moreTab.getAttribute('aria-selected'),'true');
forwardTitle='Updated WebUI';
await openFromMore('Port Forward');
await p.getByRole('link',{name:'Updated WebUI Port 8766 · PC 1'}).waitFor();
await ambientTab.click();
forwardTitle='Local WebUI';
await openFromMore('Port Forward');
const forwardLink=p.getByRole('link',{name:'Local WebUI Port 8766 · PC 1'});
assert.equal(await forwardLink.getAttribute('href'),'/#port-forward/pc1/8766');
await forwardLink.click();
await p.getByRole('heading',{name:'Forwarded full page'}).waitFor();
assert.equal(p.frames().length,1);
assert.equal(new URL(p.url()).origin,forward);
await p.waitForFunction(()=>document.querySelector('img')?.naturalWidth===1);
assert.deepEqual(await p.evaluate(async()=>{
  const xhrStatus=await new Promise(resolve=>{
    const xhr=new XMLHttpRequest();
    xhr.open('POST','/cdn-cgi/rum?probe=1');
    xhr.onloadend=()=>resolve(xhr.status);
    xhr.send('{}');
  });
  const paths=['/cdn-cgi?probe=2','/cdn-cgi/image/test','/cdn-cgi-app','/port-forward/pc1/8766/cdn-cgi/rum'];
  const responses=await Promise.all(paths.map(path=>fetch(path,{method:'POST',body:'{}'})));
  return [xhrStatus,...responses.map(response=>response.status)];
}),[204,204,204,204,204]);
await p.goBack();
await forwardLink.waitFor();
await p.goto(origin+'/#port-forward/pc1/8766');
await p.getByRole('heading',{name:'Forwarded full page'}).waitFor();
await p.goBack();
await forwardLink.waitFor();
await p.getByRole('tab',{name:'Code',exact:true}).click();
await p.locator('[data-device="mac1"]').click();
await p.frameLocator('#frame').getByRole('textbox').waitFor();
const initial=await geometry(p);assert.equal(initial.frame.bottom,844);assert.equal(initial.top.height,57);
await viewport(p,{offsetTop:40},'scroll');assert.deepEqual(await geometry(p),initial);
await viewport(p,{offsetTop:-25});assert.deepEqual(await geometry(p),initial);
const embedded=p.frameLocator('#frame');
const composer=embedded.getByRole('textbox',{name:'Message'});
const send=embedded.getByRole('button',{name:'Send'});
const stats=embedded.locator('[data-composer-dock]');
const beforeKeyboard=frameLoads;
const sendBottom=async()=>{const {y,height}=await send.boundingBox();return y+height};
assert(await stats.isVisible());
const dockHeight=(await stats.boundingBox()).height;
const normalSendGap=initial.frame.bottom-await sendBottom();
async function checkKeyboard(top,height){
  const current=await geometry(p);
  assert(current.shell.bottom>top,'keyboard pan scrolled the entire portal out of sight');
  assert.equal(current.top.top,top,'back bar is outside the visible viewport');
  assert.equal(current.top.height,initial.top.height);
  assert.equal(current.frame.bottom,top+height,'the frame should end at the keyboard');
  for(const control of [composer,send]){
    const box=await control.boundingBox();
    assert(box && box.y>=current.frame.top && box.y+box.height<=top+height,'composer controls must remain reachable');
  }
  return current;
}
// Playwright cannot invoke the iOS keyboard. Model the independent resize and
// pan that WebKit can report after focusing an input inside the iframe.
await composer.focus();
assert(await stats.isVisible(),'ordinary focus is not enough to hide statistics');
await viewport(p,{height:307,offsetTop:0});
await checkKeyboard(0,307);
await viewport(p,{offsetTop:339},'scroll');
const panned=await checkKeyboard(339,307);
await stats.waitFor({state:'hidden'});
assert.equal(panned.frame.bottom-await sendBottom(),normalSendGap-dockHeight,'send moves down by the reclaimed row');
// A picker can dismiss the keyboard and trigger a fresh resize with a pan
// on return. Continue typing without dragging the page back into view.
await viewport(p,{height:844,offsetTop:0});
assert.deepEqual(await geometry(p),initial);
await stats.waitFor({state:'visible'});
await composer.blur();
await embedded.locator('input[type=file]').setInputFiles({name:'photo.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')});
await embedded.getByText('photo.svg',{exact:true}).waitFor();
await composer.focus();
await viewport(p,{height:307,offsetTop:98});
await checkKeyboard(98,307);
await stats.waitFor({state:'hidden'});
await p.keyboard.insertText('图片说明');
assert.equal(await composer.inputValue(),'图片说明');
assert.equal(frameLoads,beforeKeyboard,'viewport updates must not reload the conversation');
await viewport(p,{offsetTop:-25},'scroll');
await checkKeyboard(0,307);
await viewport(p,{offsetTop:600},'scroll');
const keyboard=await checkKeyboard(844-307,307);
await viewport(p,{height:250,scale:2});assert.deepEqual(await geometry(p),keyboard);
await viewport(p,{height:844,offsetTop:98,scale:1});assert.deepEqual(await geometry(p),initial);
await stats.waitFor({state:'visible'});
await viewport(p,{height:300,offsetTop:100,scale:2});assert.deepEqual(await geometry(p),initial);
assert(await stats.isVisible(),'pinch zoom without a keyboard should not hide the dock');
await viewport(p,{height:844,offsetTop:0,scale:1});
await p.mouse.move(195,300);await p.mouse.wheel(0,300);await p.frames()[1].waitForFunction(()=>scrollY>0);assert.deepEqual(await geometry(p),initial);
assert.equal(await headerButtons.count(),1);
assert.equal(await p.getByRole('link',{name:'Open Code in a new tab'}).getAttribute('href'),code+'/devices/mac1/');
await p.getByRole('button',{name:'Back to computers'}).click();await p.locator('.tabbar').waitFor();assert.equal(new URL(p.url()).hash,'#code');assert.equal(await p.locator('#frame').getAttribute('src'),null);
await p.locator('[data-device="pc1"]').click();assert(await p.locator('.tabbar').isHidden());assert.equal(await p.locator('#state-text').textContent(),'Computer is offline or unreachable');assert(await p.locator('#pane-frame').isHidden());
await p.getByRole('button',{name:'Back to computers'}).click();await p.locator('.tabbar').waitFor();
// A reachable but stopped Desktop stays green and can be launched from details.
pcState='app_stopped';await p.getByRole('tab',{name:'Chat',exact:true}).click();await p.getByRole('tab',{name:'Code',exact:true}).click();await p.waitForFunction(()=>document.querySelector('[data-device="pc1"]').dataset.state==='app_stopped');assert(await p.locator('[data-device="pc1"] .dot.online').isVisible());assert.equal(await p.locator('[data-device="pc1"] .list-row-subtitle').textContent(),'0 tasks running');await p.locator('[data-device="pc1"]').click();await p.getByRole('button',{name:'Start DSH Desktop'}).click();await p.frameLocator('#frame').getByRole('textbox').waitFor();assert(await p.locator('.tabbar').isHidden());await p.getByRole('button',{name:'Back to computers'}).click();await p.locator('.tabbar').waitFor();
// Direct detail links and narrow phones use the same mobile journey.
await p.goto(origin+'/#code/mac1');await p.frameLocator('#frame').getByRole('textbox').waitFor();await p.getByRole('button',{name:'Back to computers'}).click();await p.locator('.tabbar').waitFor();
await p.setViewportSize({width:320,height:640});await viewport(p,{width:320,height:640});assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),320);
await p.screenshot({path:'.agent-work/mobile/list-320.png'});
await p.setViewportSize({width:390,height:844});await viewport(p,{width:390,height:844});await p.screenshot({path:'.agent-work/mobile/list.png'});await p.locator('[data-device="mac1"]').click();await p.frameLocator('#frame').getByRole('textbox').waitFor();await p.screenshot({path:'.agent-work/mobile/detail.png'});
await viewport(p,{height:307,offsetTop:98});
await stats.waitFor({state:'hidden'});
await stats.evaluate(el=>el.ownerDocument.defaultView.disposeFixturePlugin());
await stats.waitFor({state:'hidden'});
await viewport(p,{height:844,offsetTop:0});
await stats.waitFor({state:'visible'});
assert.deepEqual(errors,[]);await ctx.close();console.log('PASS: phone navigation / task metadata / iframe scrolling / keyboard resize and pan / image attachment / compact composer / zoom / 320px layout');
}finally{await browser.close()}
