import type {DeviceSummary} from '../../../apps/web/src/types.ts';
import type {DeviceConfig, WorkerEnv} from './types.ts';

import {codeDelegations} from './code-delegations.ts';
import {portalResponse} from './portal.ts';
import {modelManagement} from './model-management.ts';
import {deviceOrigins,portalOriginRejected} from './device-origins.ts';
import {deviceActivity} from './device-activity.ts';
import {createPortalUpstreams,isLegacyApiPath,isLocalPortalOrigin,isConnectorCallbackNavigation,portalApi} from './portal-upstreams.ts';
import {forwardedSite,forwardFromReferer,forwardList,portScopePath,portScopeSource} from './port-forward.ts';
import deviceScopeScript from './device-scope.ts';
import {adaptFileMenuBundle,isFileMenuBundle} from './remote-file-download.ts';
import {adaptSessionBundle,isSessionBundle} from './session-deep-link.ts';
export {Notifications} from './notifications.ts';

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

/** Cloudflare Worker console for DSH Desktop devices. Must run behind hostname-level Access.
 * Each device has its OWN VPC Service -> Tunnel -> computer. No home gateway.
 * A device only appears once its binding and key exist, so adding a computer is a
 * wrangler.jsonc edit plus its secret.
 *
 * Portal, Code and Port Forward have distinct Access-protected origins.
 */
const DEVICES: DeviceConfig[] = [
  {id:'mac1',label:'Mac 1',binding:'MAC1',key:'BRIDGE_KEY_MAC1',ui:'/devices/mac1/'},
  {id:'pc1',label:'PC 1',binding:'PC1',key:'BRIDGE_KEY_PC1',ui:'/devices/pc1/'},
];
const DEVICE_BY_ID=new Map(DEVICES.map(d=>[d.id,d]));
const HEADERS={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const TARGET='http://127.0.0.1:39391';
// Gateway's supported floor for manually installed DSH plugins. Update it
// when a Gateway feature actually requires a newer device release.
const MIN_DSH_PLUGIN_VERSION=[0,4,4];
function json(o: unknown,code=200){return new Response(JSON.stringify(o),{status:code,headers:{...HEADERS,'content-type':'application/json; charset=utf-8'}});}
function configuredDevices(env: WorkerEnv){return DEVICES.filter(d=>Boolean(env[d.binding]));}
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
async function probe(d: DeviceConfig, env: WorkerEnv, codeOrigin?: string): Promise<DeviceSummary>{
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

async function codeResponse(request: Request, url: URL, env: WorkerEnv, portalOrigin: string){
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

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: {access?: unknown}){
    const url=new URL(request.url);
    const devices=configuredDevices(env);
    const origins=deviceOrigins(env);
    const local=isLocalPortalOrigin(env,url,devices.length>0);
    const portal=url.hostname===env.APP_HOST||local;
    const code=url.origin===origins.code;
    const forward=url.origin===origins.forward;
    // Access handles /cdn-cgi/access/* before the Worker. Do not serve an unintended host.
    if(!portal&&!code&&!forward)return new Response('Not Found',{status:404,headers:HEADERS});
    if(!ctx?.access)return new Response('Cloudflare Access is required',{status:403,headers:HEADERS});
    if(portal){
      const dispatch=await codeDelegations(request,url,env,DEVICE_BY_ID);
      if(dispatch)return dispatch;
    }
    if(code) return codeResponse(request,url,env,'https://'+env.APP_HOST);
    if(forward){
      if(request.method==='GET'&&url.pathname===portScopePath)return new Response(portScopeSource,{headers:{...HEADERS,'content-type':'application/javascript; charset=utf-8'}});
      if(url.pathname.startsWith('/port-forward/'))return forwardedSite(request,url,env,DEVICE_BY_ID,TARGET);
      if(!/^\/(?:api\/(?:chat|platform|shared|ambient|connectors)(?:\/|$)|__portal(?:\/|$))/.test(url.pathname)
          && !isLegacyApiPath(url.pathname)){
        const response=forwardFromReferer(request,url,env,DEVICE_BY_ID);
        if(response)return response;
      }
      return json({ok:false,code:'not_found'},404);
    }
    if(url.pathname.startsWith('/devices/')||url.pathname.startsWith('/port-forward/')){
      const destination=url.pathname.startsWith('/devices/')?origins.code:origins.forward;
      return destination&&['GET','HEAD'].includes(request.method)&&!request.headers.has('upgrade')
        ?Response.redirect(destination+url.pathname+url.search,308)
        :json({ok:false,code:'not_found'},404);
    }
    if((url.pathname.startsWith('/api/')||url.pathname.startsWith('/__portal/'))
        &&portalOriginRejected(request,url)&&!isConnectorCallbackNavigation(request,url)){
      return json({ok:false,code:'origin_rejected'},403);
    }
    const activity=await deviceActivity(request,url,env,origins.code,DEVICE_BY_ID);
    if(activity)return activity;
    const models = await modelManagement(request, url, env, local);
    if(models)return models;
    const upstreams=createPortalUpstreams(env,url,devices.length>0);
    const businessResponse=await portalApi(request,url,upstreams);
    if(businessResponse)return businessResponse;
    if(request.method==='GET'&&url.pathname==='/api/port-forward'){
      return json(origins.forward ? await forwardList(devices,env,TARGET,origins.forward) : {services:[],unavailable:false});
    }
    if(url.pathname.startsWith('/api/notifications/')){
      if(!env.NOTIFICATIONS)return json({error:'not_configured'},503);
      const action=url.pathname.slice('/api/notifications/'.length);
      if(!((action==='key'&&request.method==='GET')||(['subscribe','unsubscribe','language','test'].includes(action)&&request.method==='POST')))return json({error:'not_found'},404);
      if(request.method==='POST'&&(request.headers.get('origin')!==url.origin||request.headers.get('content-type')?.split(';')[0]!=='application/json'))return json({error:'csrf_rejected'},403);
      if(Number(request.headers.get('content-length')||0)>8192)return json({error:'too_large'},413);
      const body=request.method==='POST'?await request.text():undefined;
      if(body && body.length>8192)return json({error:'too_large'},413);
      return env.NOTIFICATIONS.get(env.NOTIFICATIONS.idFromName('personal')).fetch('https://notifications/'+action,{method:request.method,headers:{'content-type':'application/json'},body});
    }
    const loadDevices=()=>Promise.all(devices.map(d=>probe(d,env,origins.code)));
    if(request.method==='GET' && url.pathname==='/api/devices')return json(await loadDevices());
    const m=/^\/api\/devices\/([a-z0-9-]+)\/start$/.exec(url.pathname);
    if(request.method==='POST' && m){
      if(request.headers.get('origin')!==url.origin || request.headers.get('content-type')?.split(';')[0]!=='application/json')return json({ok:false,code:'csrf_rejected'},403);
      const d=DEVICE_BY_ID.get(m[1]);
      const bridge=d && env[d.binding], key=d && env[d.key];
      if(!bridge||!key)return json({ok:false,code:'not_configured'},503);
      try{
        const r=await bridge.fetch(`${TARGET}/bridge/start`,{method:'POST',headers:{'x-dsh-bridge-key':key,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(8000)});
        const body=await r.json();return json(body,r.status);
      }catch{return json({ok:false,code:'connector_offline'},503);}
    }
    const notFound=()=>json({ok:false,code:'not_found'},404);
    if(isLegacyApiPath(url.pathname))return notFound();
    return (await portalResponse(request,url,env,upstreams,HEADERS,loadDevices,origins.code))
      ??notFound();
  }
};
