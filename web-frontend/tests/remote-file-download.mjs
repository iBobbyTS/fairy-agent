import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {adaptFileMenuBundle,isFileMenuBundle} from '../services/gateway/src/remote-file-download.ts';

// Point at Wrangler's upload bundle to exercise the exact script the Worker serves.
const {default:worker}=await import(process.env.DSH_TEST_WORKER
  ? pathToFileURL(resolve(process.env.DSH_TEST_WORKER)).href : '../services/gateway/src/index.ts');
const prefix='@deepseek-ai/dsh-client-ui-';
const opener=prefix+'open-in-app';
const cards=prefix+'deliverables';
const combo='??'+opener+'/client.js,'+cards+'/client.js&rev=test';
assert(isFileMenuBundle('/plugins/',combo));
assert(isFileMenuBundle('/plugins/'+opener+'/client.js','?rev=test'));
assert(!isFileMenuBundle('/plugins/',combo.replaceAll('client.js','client.js.map')));
assert(!isFileMenuBundle('/plugins/',combo.replaceAll(prefix,'@other/')));
assert(!isFileMenuBundle('/api/file',combo));

// Tiny executable fixture of the compiled seams. Optionally test the actual
// two Desktop client.js files instead (see the README).
const openFixture='window.__ModuleLoader__.load({id:`'+opener+'`,factory:()=>{'+[
  'function OpenTargetButton(props){const {applications}=props; const run=props.execute; const setMenuOpen=()=>{}; const hasMenu=props.loading===true; return {hasMenu,items:[...applications.map(app=>app)],onSelect:id=>{run(id===`reveal`?{kind:`reveal`}:{kind:`application`,id:id.slice(4)})}}}',
  'function FileOpenTarget(props){const apps=[];return {type:OpenTargetButton,props:{kind:`file`,applications:apps,defaultId:undefined}}}',
  'function FileRouteAction(props){const association={apps:[]};return {type:OpenTargetButton,props:{kind:`file`,applications:association.apps,defaultId:undefined}}}',
  'const react_jsx_runtime={jsx(){}};const _deepseek_ai_dsh_client_ui_primitives={};',
  'function apply(ctx){const pathInjected=()=>({hooks:{}});const routeInjected=()=>({report:()=>{}});ctx.record(pathInjected(),routeInjected())}',
  'const exports={};exports.apply=apply;return exports;',
].join('')+'}});';
const cardsFixture='window.__ModuleLoader__.load({id:`'+cards+'`,factory:()=>{function slots(renderSlot,file){'+
  'renderSlot(`deliverables.file.actions`,{actionUrl:`present`});renderSlot(`deliverables.review.file.actions`,{actionUrl:`changes`})}return {slots}}});';
const [openerPath,cardsPath]=process.argv.slice(2);
const openSource=openerPath?await readFile(openerPath,'utf8'):openFixture;
const cardsSource=cardsPath?await readFile(cardsPath,'utf8'):cardsFixture;
const drift=openSource.replace('const pathInjected=()=>({hooks:', 'const driftedPathInjected=()=>({hooks:');
assert.notEqual(drift,openSource);
assert.equal(adaptFileMenuBundle(drift),drift,'one changed seam must not partially patch a module');

const source=openSource+';\n'+cardsSource;
const context={access:{aud:'fixture'}};
const route='https://code.example.test/devices/mac1/plugins/'+combo;
let forwarded;
const env={APP_HOST:'agent.example.test',DSH_DEVICE_HOST:'code.example.test',DSH_FORWARD_HOST:'forward.example.test',BRIDGE_KEY_MAC1:'fixture',MAC1:{async fetch(url,init){
  forwarded={url,init};
  return new Response(source,{headers:{'content-type':'text/javascript','content-length':Buffer.byteLength(source),etag:'fixture'}});
}}};
const request=new Request(route,{headers:{range:'bytes=0-200','if-none-match':'fixture',cookie:'private'}});
assert.equal((await worker.fetch(request,env,{})).status,403);
assert.equal(forwarded,undefined);
const response=await worker.fetch(request,env,context);
assert.equal(response.status,200);
assert.equal(response.headers.get('etag'),null);
assert.equal(response.headers.get('content-length'),null);
assert.equal(forwarded.init.headers.get('range'),null);
assert.equal(forwarded.init.headers.get('if-none-match'),null);
assert.equal(forwarded.init.headers.get('cookie'),null);
assert.equal(forwarded.init.headers.get('accept-encoding'),'identity');
const script=await response.text();
assert.match(script,/downloadPath:file.path,actionUrl:/);
assert.equal(script.match(/downloadPath:file.path,actionUrl:/g).length,2);
assert.equal(adaptFileMenuBundle(script),script);

const modules=new Map(), downloads=[], blobs=[], notices=[], reads=[];
class BrowserURL extends URL {
  static createObjectURL(blob){blobs.push(blob);return 'blob:test';}
  static revokeObjectURL(){}
}
const document={documentElement:{lang:'zh-CN'},querySelector:()=>({}),body:{append(){}},createElement(tag){
  assert.equal(tag,'a');return {click(){downloads.push(this.download);},remove(){}};
}};
const sandbox=vm.createContext({window:{__ModuleLoader__:{load(row){modules.set(row.id,row.factory);}}},document,
  URL:BrowserURL,Blob,AbortSignal,AbortController,fetch:async()=>Response.json({available:false}),setTimeout:()=>0,clearTimeout(){}});
// Capture private components for testing only, without changing their execution.
const instrumented=script.replace('exports.apply=apply;', 'exports.apply=apply;exports.controls={OpenTargetButton,FileOpenTarget,FileRouteAction};');
vm.runInContext(instrumented,sandbox);
const jsx=(type,props)=>({type,props});
const store=value=>({getSnapshot:()=>value,set:next=>{value=next;},subscribe:()=>()=>{}});
const primitives={Menu:'Menu',IconDownloadOutlineRegular:'DownloadIcon'};
const open=modules.get(opener)(name=>({
  'react/jsx-runtime':{jsx,jsxs:jsx},
  react:{useState:initial=>[initial,()=>{}],useRef:current=>({current}),useEffect(){},useCallback:fn=>fn,useSyncExternalStore:(_,get)=>get()},
  '@deepseek-ai/dsh-client-ui-primitives':primitives,
  '@deepseek-ai/dsh-client-store':{createSnapshotStore:store},
}[name]??{}));
const slots=new Map();let injected;
const ctx={record(...data){injected=data;},effect(){},locale:{bind:()=>key=>key},
  slots:{inject(key,register){if(/document\.(?:actions|unpreviewable)|deliverables\./.test(key))register();},register(spec){slots.set(spec.name,spec.inject());}},
  contextMenus:{notify:(...args)=>notices.push(args)},
  remote:{workspaceFiles:{async readBytes(session,path,options,signal){
    assert(signal instanceof AbortSignal);reads.push([session,path]);
    if(path==='denied.txt')return {ok:false};
    if(path==='partial.txt')return {ok:true,value:{eof:false,data:[1]}};
    return {ok:true,value:{eof:true,data:[0,13,10,255]}};
  }}},
};
open.apply(ctx);
const pathInjected=injected?.[0]??slots.get('sidebar.right.tab.document.actions');
const routeInjected=injected?.[1]??slots.get('deliverables.file.actions');
const {OpenTargetButton,FileOpenTarget,FileRouteAction}=open.controls;
const common={sessionId:'session-test',t:key=>key,useOpenInAppDesktop:()=>true,available:true};
const preview=path=>FileOpenTarget({...pathInjected,...common,absolutePath:path}).props;
const delivery=path=>FileRouteAction({...routeInjected,...common,actionUrl:'/api/present.open',downloadPath:path}).props;
const render=input=>{const menu=OpenTargetButton(input);return menu.props??menu;};
let native=[];
const fileMenu=render({...preview('/demo/测试.txt'),report(){},execute:async intent=>native.push(intent.kind),applications:[{id:'textedit',name:'TextEdit',icon:null}]});
assert.equal(fileMenu.items[0].label,'下载到此设备');
fileMenu.onSelect('dsh-cf-download');
await new Promise(setImmediate);
assert.deepEqual(downloads,['测试.txt']);
assert.deepEqual(Array.from(new Uint8Array(await blobs[0].arrayBuffer())),[0,13,10,255]);
assert.deepEqual(reads,[['session-test','/demo/测试.txt']]);
assert.deepEqual(native,[]);
fileMenu.onSelect('app:textedit');await new Promise(setImmediate);
assert.deepEqual(native,['application']);

await delivery('C:\\demo\\report.pdf').download();
assert.equal(downloads.at(-1),'report.pdf');
assert.equal(reads.at(-1)[0],'session-test');
assert(!delivery(undefined).download);
assert(!render({kind:'directory',applications:[{id:'folder'}],t:key=>key}).items.some(item=>item.id==='dsh-cf-download'));
for(const path of ['denied.txt','partial.txt']){await delivery(path).download();assert.equal(notices.at(-1)[1],false);}
assert.equal(downloads.length,2);

// Match the phone journey: bytes finish asynchronously in the iframe, and the
// native save/share call must start on a fresh tap in the top-level document.
const shared=[], topNodes=[];
function element(tag){
  const events=new Map();
  return {tag,style:{},children:[],setAttribute(){},append(...nodes){this.children.push(...nodes);},
    addEventListener(type,handler){events.set(type,handler);},dispatch(type){return events.get(type)?.();},
    showModal(){this.open=true;},close(){this.open=false;},remove(){this.removed=true;}};
}
const phone={userAgent:'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15',platform:'iPhone',maxTouchPoints:5,
  canShare:({files})=>files.length===1,share({files}){shared.push(files[0]);return Promise.resolve();}};
Object.assign(sandbox,{navigator:phone});
Object.assign(sandbox.window,{navigator:phone,top:{document:{createElement:element,body:{append(node){topNodes.push(node);}}},
  navigator:phone,File,Blob,URL:BrowserURL},addEventListener(){},removeEventListener(){}});
await delivery('outputs/on-phone.txt').download();
assert.equal(downloads.length,2,'iPhone must not synthesize an iframe download');
assert.equal(shared.length,0,'preparation alone must not open the share sheet');
const sheet=topNodes.at(-1);assert.equal(sheet?.tag,'dialog');assert(sheet.open);
const controls=sheet.children.flatMap(node=>node.children).concat(sheet.children);
const share=controls.find(node=>node.tag==='button'&&node.textContent==='存储到「文件」或分享');
assert(share,'Missing top-level share button');
assert(controls.some(node=>node.tag==='a'&&node.download==='on-phone.txt'),'Missing manual download fallback');
const clicked=share.dispatch('click');
assert.equal(shared.length,1,'share API must run synchronously during the fresh click');
assert.equal(shared[0].name,'on-phone.txt');
assert.deepEqual(Array.from(new Uint8Array(await shared[0].arrayBuffer())),[0,13,10,255]);
await clicked;
assert(sheet.removed,'completed share should dismiss the sheet');
phone.share=()=>Promise.reject(new DOMException('cancelled','AbortError'));
await delivery('outputs/cancelled-share.txt').download();
const cancelled=topNodes.at(-1);
await cancelled.children.at(-1).children[0].dispatch('click');
assert(!cancelled.removed,'cancelled native share leaves the ready file available');
phone.canShare=()=>false;
await delivery('outputs/unshareable.txt').download();
assert(cancelled.removed,'preparing another file closes the previous sheet');
const fallback=topNodes.at(-1).children.at(-1).children;
assert.equal(fallback[0].download,'unshareable.txt');
assert.equal(fallback[0].href,'blob:test');
fallback[1].dispatch('click');
assert(topNodes.at(-1).removed);
const frameNodes=[];
Object.assign(sandbox.window,{
  top:{get document(){throw new DOMException('Cross-origin frame', 'SecurityError');}},
  document:{createElement:element,body:{append(node){frameNodes.push(node);}}},
  File,Blob,URL:BrowserURL,
});
await delivery('outputs/isolated-code-frame.txt').download();
assert.equal(frameNodes.at(-1).children.at(-1).children[0].download,'isolated-code-frame.txt');
console.log('PASS: Worker proxy, release bundle compatibility, exact bytes, native open, denied reads, iPhone share and isolated-frame download fallback');