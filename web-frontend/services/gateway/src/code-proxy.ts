import type {DeviceSummary} from '../../../apps/web/src/types.ts';
import type {DeviceConfig, WorkerEnv} from './types.ts';
import deviceScopeScript from './device-scope.ts';
import {adaptFileMenuBundle,isFileMenuBundle} from './remote-file-download.ts';
import {adaptSessionBundle,isSessionBundle} from './session-deep-link.ts';

interface BridgeStatus {
  ok: boolean;
  profile: string;
  state: string;
  appRunning?: boolean;
  hostReady?: boolean;
  managedUpdates?: boolean;
  pluginUpdate?: string;
  pluginVersion?: string | null;
}

// Shared by the VPC Worker and the private device listener. Only the transport changes.
export const DEVICES: DeviceConfig[] = [
  {id:'mac1',label:'Mac 1',binding:'MAC1',key:'BRIDGE_KEY_MAC1',ui:'/devices/mac1/'},
  {id:'pc1',label:'PC 1',binding:'PC1',key:'BRIDGE_KEY_PC1',ui:'/devices/pc1/'},
];
export const DEVICE_BY_ID=new Map(DEVICES.map(d=>[d.id,d]));
export const HEADERS={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
export const TARGET='http://127.0.0.1:39391';
// Gateway's supported floor for manually installed DSH plugins. Update it
// when a Gateway feature actually requires a newer device release.
const MIN_DSH_PLUGIN_VERSION=[0,4,4];
export function json(o: unknown,code=200){return new Response(JSON.stringify(o),{status:code,headers:{...HEADERS,'content-type':'application/json; charset=utf-8'}});}
function restartStatus(info: BridgeStatus){
  if(info.state!=='ready')return null;
  if(info.managedUpdates===true&&Object.hasOwn(info,'pluginUpdate')){
    if(['restart_required','update_failed','updating'].includes(info.pluginUpdate ?? ''))return info.pluginUpdate;
    return null;
  }
  if(!Object.hasOwn(info,'pluginVersion'))return info.managedUpdates===true?'legacy_plugin':'bridge_update';
  if(info.pluginVersion===null)return 'legacy_plugin';
  const version=typeof info.pluginVersion==='string'&&/^\d+\.\d+\.\d+$/.test(info.pluginVersion)?info.pluginVersion.split('.').map(Number):null;
  if(!version)return 'legacy_plugin';
  const difference=version.findIndex((part,index)=>part!==MIN_DSH_PLUGIN_VERSION[index]);
  return difference>=0&&version[difference]<MIN_DSH_PLUGIN_VERSION[difference]?'legacy_plugin':null;
}
export async function probe(d: DeviceConfig, env: WorkerEnv, codeOrigin?: string): Promise<DeviceSummary>{
  const ui=codeOrigin ? codeOrigin+d.ui : null;
  const bridge=env[d.binding], key=env[d.key];
  if(!bridge || !key || !ui)return {id:d.id,label:d.label,ui,state:'not_configured'};
  try{
    const r=await bridge.fetch(`${TARGET}/bridge/status`,{headers:{'x-dsh-bridge-key':key},signal:AbortSignal.timeout(4000)});
    if(!r.ok) return {id:d.id,label:d.label,ui,state:'bridge_error',status:r.status};
    const info=await r.json<BridgeStatus>();
    if(!info.ok || info.profile!=='desktop')throw new Error('invalid bridge response');
    return {id:d.id,label:d.label,ui,state:info.state,appRunning:info.appRunning,hostReady:info.hostReady,restartStatus:restartStatus(info)};
  }catch{return {id:d.id,label:d.label,ui,state:'connector_offline'};}
}

// Third-party DSH plugins sometimes use root-relative APIs instead of document.baseURI.
// Scope those browser transports to this frame's explicit device, never a cookie.
function deviceBootstrap(id: string, portalOrigin: string){
  return '<style>:where(html,body){color-scheme:light dark;background:Canvas}html[data-fairy-keyboard] [data-composer-dock]{display:none!important}</style>'
    +'<script>('+deviceScopeScript+')('+JSON.stringify('/devices/'+id)+');'
    +'addEventListener("message",e=>{if(e.source===parent&&e.origin==='+JSON.stringify(portalOrigin)
    +'&&e.data?.type==="fairy-device-keyboard"&&typeof e.data.open==="boolean")document.documentElement.toggleAttribute("data-fairy-keyboard",e.data.open)});</script>';
}

export async function codeResponse(request: Request, url: URL, env: WorkerEnv, portalOrigin: string){
  const deviceRoute=/^\/devices\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
  if(deviceRoute){
    const d=DEVICE_BY_ID.get(deviceRoute[1]);
    const bridge=d && env[d.binding], key=d && env[d.key];
    if(!d||!bridge||!key)return json({ok:false,code:'not_configured'},404);
    if(!deviceRoute[2])return Response.redirect(url.origin+url.pathname+'/'+url.search,308);
    const path=deviceRoute[2];
    if(path==='/bridge'||path.startsWith('/bridge/'))return json({ok:false,code:'not_found'},404);
    if((!['GET','HEAD','OPTIONS'].includes(request.method)||request.headers.get('upgrade'))&&request.headers.get('origin')!==url.origin)return json({ok:false,code:'csrf_rejected'},403);
    const menuBundle=request.method==='GET'&&isFileMenuBundle(path,url.search);
    const sessionBundle=request.method==='GET'&&isSessionBundle(path,url.search);
    const headers=new Headers(request.headers);
    for(const h of ['cookie','authorization','cf-access-jwt-assertion','cf-access-authenticated-user-email','cf-access-client-id','cf-access-client-secret','x-dsh-bridge-key'])headers.delete(h);
    headers.set('x-dsh-bridge-key',key);
    if(menuBundle||sessionBundle){
      // Fetch the complete, uncompressed script before adapting it.
      for(const h of ['range','if-range','if-none-match','if-modified-since'])headers.delete(h);
      headers.set('accept-encoding','identity');
    }
    headers.set('host',url.host);
    if(headers.has('origin'))headers.set('origin','https://'+url.host);
    try{
      const response=await bridge.fetch('http://'+url.host+path+url.search,{method:request.method,headers,body:['GET','HEAD'].includes(request.method)?undefined:request.body,redirect:'manual'});
      if(response.status===101)return response;
      const out=new Headers(response.headers);
      for(const header of ['set-cookie','x-frame-options','clear-site-data','service-worker-allowed',
        'access-control-allow-origin','access-control-allow-credentials'])out.delete(header);
      out.set('cache-control','no-store');
      out.set('cross-origin-resource-policy','same-origin');
      out.set('x-content-type-options','nosniff');
      const location=out.get('location');
      if(location){const target=new URL(location,url.origin+path);if(target.origin===url.origin)out.set('location',url.origin+'/devices/'+d.id+target.pathname+target.search+target.hash);}
      let body: BodyInit | null=response.body;
      if(out.get('content-type')?.includes('text/html')){
        body=(await response.text()).replace(/<head([^>]*)>/i,match=>match+deviceBootstrap(d.id,portalOrigin));
        out.delete('content-length');out.delete('content-encoding');
        const ancestors = "frame-ancestors 'self' "+portalOrigin;
        const policy = out.get('content-security-policy') ?? '';
        const directive = /(^|[;,])\s*frame-ancestors(?:\s[^;,]*)?(?=[;,]|$)/gi;
        const nextPolicy = policy.replace(directive, (_, separator) => separator+' '+ancestors);
        out.set('content-security-policy', nextPolicy !== policy ? nextPolicy.trim() : policy ? policy+', '+ancestors : ancestors);
        if(url.searchParams.has('dshSession'))out.set('referrer-policy','no-referrer');
      }else if((menuBundle||sessionBundle)&&response.status===200&&/javascript/i.test(out.get('content-type')||'')&&!out.has('content-encoding')){
        const original=await response.text();
        body=menuBundle?adaptFileMenuBundle(original):original;
        if(sessionBundle)body=adaptSessionBundle(body);
        if(body!==original)for(const h of ['content-length','etag','last-modified','digest','content-digest','accept-ranges','sourcemap','x-sourcemap'])out.delete(h);
      }
      return new Response(body,{status:response.status,headers:out});
    }catch{return json({ok:false,code:'connector_offline'},503);}
  }
  return json({ok:false,code:'not_found'},404);
}
