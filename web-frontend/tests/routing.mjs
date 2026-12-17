// Browser consumer checks for plugins that use root-relative resources.
import assert from 'node:assert/strict';
import worker from '../services/gateway/src/index.ts';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
const origin='https://code.example.test';
const seen=[];
const fixture=`<!doctype html><head><base href="./"></head><body><script>
Promise.all([fetch('/api/plugin').then(r=>r.text()),new Promise(resolve=>{const x=new XMLHttpRequest();x.open('GET','/api/xhr');x.onload=()=>resolve(x.responseText);x.send()})]).then(values=>{document.body.dataset.device=values.join(',')});
const pet=document.createElement('div');pet.style.backgroundImage='url("/pet/sprite.png")';document.body.append(pet);
const img=document.createElement('img');img.setAttribute('src','/pet/icon.png');document.body.append(img);
</script></body>`;
function bridge(id){return {async fetch(url){const path=new URL(url).pathname;seen.push([id,path]);return path==='/'?new Response(fixture,{headers:{'content-type':'text/html'}}):new Response(id);}};}
const env={APP_HOST:'agent.example.test',DSH_DEVICE_HOST:'code.example.test',DSH_FORWARD_HOST:'forward.example.test',MAC1:bridge('mac1'),PC1:bridge('pc1'),BRIDGE_KEY_MAC1:'key',BRIDGE_KEY_PC1:'key'};
try{
 const ctx=await browser.newContext();const errors=[];ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 await ctx.route(origin+'/**',async route=>{const response=await worker.fetch(new Request(route.request().url()),env,{access:{aud:'test'}});await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});});
 const pages=await Promise.all(['mac1','pc1'].map(async id=>{const p=await ctx.newPage();await p.goto(origin+'/devices/'+id+'/');await p.waitForFunction(()=>document.body.dataset.device);return p;}));
 for(let i=0;i<pages.length;i++){
  const id=['mac1','pc1'][i];assert.equal(await pages[i].getAttribute('body','data-device'),id+','+id);
  assert.match(await pages[i].locator('div').getAttribute('style'),new RegExp('/devices/'+id+'/pet/sprite.png'));
  for(const path of ['/api/plugin','/api/xhr','/pet/sprite.png','/pet/icon.png'])assert(seen.some(([device,url])=>device===id&&url===path),id+' missing '+path);
 }
 assert.deepEqual(errors,[]);console.log('PASS: concurrent devices / plugin fetch / XHR / DOM and CSS resources');
}finally{await browser.close();}
