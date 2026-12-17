import type {DeviceConfig, WorkerEnv} from './types.ts';
import deviceScopeScript,{cloudflarePath} from './device-scope.ts';

const namespace='/bridge/port-forward';
const safeMethods=['GET','HEAD','OPTIONS'];
const route=/^\/port-forward\/([a-z0-9-]+)\/([1-9][0-9]{0,4})(\/.*)?$/;
export const portScopePath='/dsh-port-scope.js';
export const portScopeSource='('+deviceScopeScript+')(document.currentScript.dataset.prefix,true);';

function forwardDevice(devices: ReadonlyMap<string, DeviceConfig>, env: WorkerEnv, id: string, port: string){
  const device=devices.get(id);
  if(!device||Number(port)>65535)return;
  const bridge=env[device.binding], key=env[device.key];
  if(bridge&&key)return {bridge,key};
}

export function forwardFromReferer(request: Request, url: URL, env: WorkerEnv, devices: ReadonlyMap<string, DeviceConfig>){
  if(!['GET','HEAD'].includes(request.method)||request.headers.has('upgrade')||cloudflarePath.test(url.pathname))return;
  const referer=request.headers.get('referer');
  if(!referer)return;
  let source;
  try{source=new URL(referer);}catch{return;}
  if(source.origin!==url.origin)return;
  const match=route.exec(source.pathname);
  if(!match)return;
  const [,id,port,path]=match;
  if(!path||!forwardDevice(devices,env,id,port))return;
  // Give the browser the scoped URL for cookies and relative imports.
  return new Response(null,{status:307,headers:{
    'cache-control':'no-store',location:'/port-forward/'+id+'/'+port+url.pathname+url.search
  }});
}

function error(status: number, message: string){
  return new Response(message,{status,headers:{'cache-control':'no-store','content-type':'text/plain; charset=utf-8','x-content-type-options':'nosniff'}});
}

export async function forwardList(devices: DeviceConfig[], env: WorkerEnv, target: string, origin: string){
  const configured=devices.filter(d=>env[d.key]);
  const results=await Promise.allSettled(configured.map(async d=>{
    const bridge=env[d.binding], key=env[d.key];
    if(!bridge||!key)throw Error('Device binding is unavailable');
    const response=await bridge.fetch(target+namespace,{headers:{'x-dsh-bridge-key':key},signal:AbortSignal.timeout(4000)});
    if(!response.ok)throw Error('Cannot read local port forwarding configuration');
    const entries=await response.json<{title: string; port: number}[]>();
    return entries.map(({title,port})=>({
      device:d.id,title,port,url:origin+'/port-forward/'+d.id+'/'+port+'/'
    }));
  }));
  const unavailableDevices=results.flatMap((result,index)=>result.status==='rejected'?[configured[index].id]:[]);
  return {services:results.flatMap(result=>result.status==='fulfilled'?result.value:[]),
    unavailable:unavailableDevices.length>0,unavailableDevices};
}

function scopeRootPath(value: string | null, prefix: string){
  return value?.startsWith('/')&&!value.startsWith('//')&&!cloudflarePath.test(value)?prefix+value:value;
}

function scopeHtml(response: Response, prefix: string){
  const attributes=['href','src','action','formaction','poster'];
  const selector=attributes.map(attr=>'['+attr+']').join(',');
  return new HTMLRewriter()
    .on('head',{element(element){element.prepend('<script src="'+portScopePath+'" data-prefix="'+prefix+'"></script>',{html:true});}})
    .on(selector,{element(element){
      for(const attr of attributes){
        const original=element.getAttribute(attr);
        const next=scopeRootPath(original,prefix);
        if(next!==null&&next!==original)element.setAttribute(attr,next);
      }
    }}).transform(response);
}

export async function forwardedSite(request: Request, url: URL, env: WorkerEnv, devices: ReadonlyMap<string, DeviceConfig>, target: string){
  const match=route.exec(url.pathname);
  if(!match)return error(404,'Service not configured');
  const [,deviceId,port,path]=match;
  const device=forwardDevice(devices,env,deviceId,port);
  if(!device)return error(404,'Service not configured');
  const prefix='/port-forward/'+deviceId+'/'+port;
  if(!path)return Response.redirect(url.origin+prefix+'/'+url.search,308);
  const upgrade=request.headers.get('upgrade');
  if((upgrade||!safeMethods.includes(request.method))&&request.headers.get('origin')!==url.origin)return error(403,'Origin rejected');
  const headers=new Headers(request.headers);
  for(const key of ['host','authorization','cf-access-jwt-assertion','cf-access-authenticated-user-email','cf-access-client-id','cf-access-client-secret','x-dsh-bridge-key'])headers.delete(key);
  const cookiePrefix='dshpf_'+deviceId+'_'+port+'_';
  const cookies=(headers.get('cookie')||'').split(';').map(value=>value.trim()).filter(value=>value.startsWith(cookiePrefix)).map(value=>value.slice(cookiePrefix.length));
  headers.delete('cookie');
  if(cookies.length)headers.set('cookie',cookies.join('; '));
  headers.set('x-dsh-bridge-key',device.key);
  // Documents are rewritten before delivery, so request the full representation.
  if(request.headers.get('sec-fetch-dest')==='document'||request.headers.get('accept')?.includes('text/html')){
    for(const key of ['if-none-match','if-modified-since','range','if-range'])headers.delete(key);
  }
  try{
    const res=await device.bridge.fetch(target+namespace+'/'+port+path+url.search,{
      method:request.method,headers,redirect:'manual',
      body:['GET','HEAD'].includes(request.method)?undefined:request.body
    });
    if(res.status===101)return res;
    const out=new Headers(res.headers);
    for(const key of ['set-cookie','service-worker-allowed','clear-site-data','access-control-allow-origin','access-control-allow-credentials'])out.delete(key);
    out.set('cache-control','no-store');
    out.set('cross-origin-resource-policy','same-origin');
    out.set('x-content-type-options','nosniff');
    for(const cookie of typeof res.headers.getAll==='function'?res.headers.getAll('Set-Cookie'):res.headers.getSetCookie()){
      if(!/^[^=;]+=/.test(cookie))continue;
      const scoped=cookie.replace(/;\s*(?:domain|path)=[^;]*/ig,'');
      out.append('set-cookie',cookiePrefix+scoped+'; Path='+prefix+'/; Secure');
    }
    const location=out.get('location');
    const scopedLocation=scopeRootPath(location,prefix);
    if(scopedLocation!==null&&scopedLocation!==location)out.set('location',scopedLocation);
    const isHtml=!!res.body&&out.get('content-type')?.includes('text/html');
    if(isHtml){
      for(const key of ['content-length','content-encoding','etag','content-digest','digest','accept-ranges'])out.delete(key);
    }
    const response=new Response(res.body,{status:res.status,headers:out});
    return isHtml?scopeHtml(response,prefix):response;
  }catch{return error(503,'The computer is offline or its tunnel is unavailable.');}
}
