import type {WorkerEnv} from './types.ts';
import {isJsonContentType} from './content-type.ts';
import {DEVICES, DEVICE_BY_ID, HEADERS, TARGET, json, probe, codeResponse} from './code-proxy.ts';
import {directDirectory, issueTicket} from './direct.ts';
import {CompactEncrypt, importJWK} from 'jose';

import {codeDelegations} from './code-delegations.ts';
import {portalResponse} from './portal.ts';
import {modelManagement} from './model-management.ts';
import {deviceOrigins,portalOriginRejected} from './device-origins.ts';
import {deviceActivity} from './device-activity.ts';
import {createPortalUpstreams,isLegacyApiPath,isLocalPortalOrigin,isConnectorCallbackNavigation,portalApi} from './portal-upstreams.ts';
import {forwardedSite,forwardFromReferer,forwardList,portScopePath,portScopeSource} from './port-forward.ts';
export {Notifications} from './notifications.ts';

/** Cloudflare Worker console for DSH Desktop devices. Must run behind hostname-level Access.
 * Each device has its OWN VPC Service -> Tunnel -> computer. No home gateway.
 * A device only appears once its binding and key exist, so adding a computer is a
 * wrangler.jsonc edit plus its secret.
 *
 * Portal, Code and Port Forward have distinct Access-protected origins.
 */
function configuredDevices(env: WorkerEnv){return DEVICES.filter(d=>Boolean(env[d.binding]));}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: {access?: CloudflareAccessContext}){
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
    if(url.pathname==='/api/direct/ticket'){
      return issueTicket(request,directDirectory(env,devices,url),async target=>{
        const access=ctx.access;
        if(!access || !env.FAIRY_DIRECT_ACCESS_AUD || access.aud!==env.FAIRY_DIRECT_ACCESS_AUD ||
            !env.FAIRY_DIRECT_SIGNING_JWK)return;
        const identity=await access.getIdentity();
        const subject=identity?.user_uuid || identity?.email;
        if(!subject)return;
        const key=JSON.parse(env.FAIRY_DIRECT_SIGNING_JWK);
        if(!target.startsWith('nas:'))return {subject,key};
        // Chat independently verifies the original Access JWT. Never expose it to Portal JS.
        const assertion=request.headers.get('cf-access-jwt-assertion');
        if(!assertion || assertion.length>8192 || !env.FAIRY_NAS_ENCRYPTION_JWK)return;
        const recipient=JSON.parse(env.FAIRY_NAS_ENCRYPTION_JWK);
        if(recipient.kty!=='RSA'||recipient.d)return;
        const sealed=await new CompactEncrypt(new TextEncoder().encode(assertion))
          .setProtectedHeader({alg:'RSA-OAEP-256',enc:'A256GCM'})
          .encrypt(await importJWK(recipient,'RSA-OAEP-256'));
        return {subject,key,sealed};
      });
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
      if(request.method==='POST'&&(request.headers.get('origin')!==url.origin||!isJsonContentType(request.headers.get('content-type'))))return json({error:'csrf_rejected'},403);
      if(Number(request.headers.get('content-length')||0)>8192)return json({error:'too_large'},413);
      const body=request.method==='POST'?await request.text():undefined;
      if(body && body.length>8192)return json({error:'too_large'},413);
      return env.NOTIFICATIONS.get(env.NOTIFICATIONS.idFromName('personal')).fetch('https://notifications/'+action,{method:request.method,headers:{'content-type':'application/json'},body});
    }
    const loadDevices=()=>Promise.all(devices.map(d=>probe(d,env,origins.code)));
    if(request.method==='GET' && url.pathname==='/api/devices')return json(await loadDevices());
    const status=/^\/api\/devices\/([a-z0-9-]+)\/status$/.exec(url.pathname);
    if(request.method==='GET' && status){
      const device=devices.find(d=>d.id===status[1]);
      return device ? json(await probe(device,env,origins.code)) : json({code:'not_configured'},404);
    }
    const m=/^\/api\/devices\/([a-z0-9-]+)\/start$/.exec(url.pathname);
    if(request.method==='POST' && m){
      if(request.headers.get('origin')!==url.origin || !isJsonContentType(request.headers.get('content-type')))return json({ok:false,code:'csrf_rejected'},403);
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
    // Don't probe any Tunnel before the client has selected a route (including Direct only).
    const directory=url.pathname==='/' || url.pathname==='/sw.js' ? directDirectory(env,devices,url) : new Map<string,string>();
    const lanOrigin=directory.get('nas:lan'),vpnOrigin=directory.get('nas:vpn');
    const initial=async()=>devices.map(d=>({
      id:d.id,label:d.label,state:'connecting',ui:origins.code ? origins.code+d.ui : null,
      directOrigin:directory.get('code:'+d.id),
      lanOrigin:directory.get('code:'+d.id+':lan'),
      vpnOrigin:directory.get('code:'+d.id+':vpn'),
    }));
    return (await portalResponse(request,url,env,upstreams,HEADERS,initial,origins.code,
      lanOrigin || vpnOrigin ? {lanOrigin,vpnOrigin} : undefined))
      ??notFound();
  }
};
