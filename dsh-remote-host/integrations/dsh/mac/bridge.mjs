#!/usr/bin/env node
/** Per-device DSH Desktop bridge. Node 22+, no npm dependencies. Runs on macOS and Windows.
 * POSIX: socket-activated by a per-user launchd agent; WINDOWS: a resident logon task
 * (set DSH_BRIDGE_IDLE_MS=0), because Windows has no equivalent of fd-passing activation.
 * The fallback direct listen is for smoke-testing only. DSH credentials never leave this process.
 */
import http from 'node:http';
import {portForward} from './port-forward.mjs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { timingSafeEqual } from 'node:crypto';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const PORT = Number(process.env.DSH_BRIDGE_PORT || 39391);
const REGISTRY = process.env.DSH_BRIDGE_REGISTRY || join(homedir(), '.dsh-cloudflare', 'host.json');
const DEFAULT_APP_PATH = IS_WIN
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
  : '/Applications/DeepSeek Harness.app';
const APP_PATH = process.env.DSH_APP_PATH || DEFAULT_APP_PATH;
const SHARED_KEY = process.env.DSH_BRIDGE_SHARED_KEY || '';
// macOS matches the executable path inside the bundle; Windows tasklist matches an image name.
const PROCESS_PATTERN = process.env.DSH_PROCESS_PATTERN || (IS_WIN ? 'DeepSeek Harness.exe' : 'DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
const START_ALLOWED = process.env.DSH_TEST_MODE !== '1' && (IS_MAC || IS_WIN);
const NO_CACHE = {'cache-control':'no-store', 'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer'};
const SAFE_HEADERS = new Set(['accept','accept-language','accept-encoding','content-type','content-length', 'if-none-match','if-modified-since','range','user-agent', 'sec-websocket-key', 'sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']);
const BROKEN_HEADERS = new Set(['set-cookie', 'content-length','transfer-encoding','connection','keep-alive','proxy-authorization','proxy-authenticate','upgrade','te','trailer']);
let cookieCache = null;
let authRetry = {url:'',until:0};
let authFlight = null;
let lastActivity = Date.now();
const idleMillis = Number(process.env.DSH_BRIDGE_IDLE_MS || 60_000);
function sendJson(res, status, data) { const body=JSON.stringify(data); res.writeHead(status, {...NO_CACHE, 'content-type':'application/json; charset=utf-8', 'content-length':Buffer.byteLength(body)});res.end(body); }
function constantEquals(given, expected) { if (!expected || typeof given !== 'string') return false; const a=Buffer.from(given), b=Buffer.from(expected);return a.length===b.length && timingSafeEqual(a,b); }
function authenticControl(req) { return constantEquals(req.headers['x-dsh-bridge-key'], SHARED_KEY); }
async function dshProcessRunning(){
  if (process.env.DSH_TEST_MODE==='1') return process.env.DSH_TEST_RUNNING==='1';
  if (IS_WIN) {
    // Windows has no pgrep. tasklist exits 0 even with no match, so read the image name back.
    try {
      const {stdout}=await execFileAsync('tasklist',['/FI',`IMAGENAME eq ${PROCESS_PATTERN}`,'/NH','/FO','CSV'],{timeout:2000,windowsHide:true});
      return stdout.toLowerCase().includes(PROCESS_PATTERN.toLowerCase());
    } catch { return false; }
  }
  try {const {stdout}=await execFileAsync('pgrep',['-fl',PROCESS_PATTERN],{timeout:1500}); return stdout.split('\n').some(x=>x.includes(PROCESS_PATTERN) && !x.includes('pgrep -fl'));} catch{return false;}
}
async function launchApp(){
  // `open -a` returns immediately; spawn+unref is the Windows equivalent. stat() first so a
  // missing app reports app_not_found instead of an asynchronous ENOENT on the child.
  if (IS_WIN) {
    await stat(APP_PATH);
    spawn(APP_PATH,[],{detached:true,stdio:'ignore'}).unref();
    return;
  }
  await execFileAsync('/usr/bin/open',['-a',APP_PATH],{timeout:5000});
}
async function loadSnapshot(){
  try {
    const info=await stat(REGISTRY);
    // POSIX mode bits are the local secrecy signal. Windows has none (stat().mode is a
    // synthesized 0666 for every file), so there the registry relies on the %USERPROFILE%
    // ACL applied by windows/install-bridge.ps1 instead of an always-false mode check.
    const privateMode=IS_WIN || (info.mode & 0o077)===0;
    if ((Date.now()-info.mtimeMs)>15_000 || !privateMode) return null;
    const j=JSON.parse(await readFile(REGISTRY,'utf8'));
    if(!Number.isInteger(j.port)||j.port<1||j.port>65535||typeof j.url!=='string') return null;
    const u=new URL(j.url);
    if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||Number(u.port)!==j.port||!u.searchParams.get('token'))return null;
    return {port:j.port,url:j.url,updatedAt:j.updatedAt||null,pluginVersion:typeof j.pluginVersion==='string'?j.pluginVersion:null,
      delegationKey:typeof j.delegationKey==='string'&&/^[0-9a-f]{64}$/.test(j.delegationKey)?j.delegationKey:undefined};
  }catch{return null;}
}
async function getAuthenticatedHost(){
  const snapshot=await loadSnapshot();if(!snapshot){cookieCache=null;return null;}
  if(cookieCache?.url===snapshot.url && Date.now()-cookieCache.checked<15_000) return {...cookieCache,...snapshot};
  if(authFlight?.url===snapshot.url) return authFlight.promise;
  const flight={url:snapshot.url,promise:null};
  flight.promise=(async()=>{
    if(authRetry.url===snapshot.url && Date.now()<authRetry.until) return null;
    // The launch token mints a new login on every exchange. Keep the cookie and
    // check it against the Host; exchanging the token on each poll grows the login
    // ledger until a write stalls and hostReady starts flapping. One in-flight
    // check is shared by concurrent callers so a burst mints at most one login.
    if(cookieCache?.url===snapshot.url){
      try{
        const response=await fetch(`http://127.0.0.1:${snapshot.port}/`,{headers:{cookie:cookieCache.cookie},redirect:'manual',signal:AbortSignal.timeout(1200)});
        const valid=response.status===200;await response.body?.cancel();
        if(valid){authRetry={url:'',until:0};cookieCache={...cookieCache,...snapshot,checked:Date.now()};return cookieCache;}
        if(response.status!==401 && response.status!==403){authRetry={url:snapshot.url,until:Date.now()+5000};return null;}
      }catch{authRetry={url:snapshot.url,until:Date.now()+5000};return null;}
      cookieCache=null;
    }
    try{
      const response=await fetch(snapshot.url,{redirect:'manual',signal:AbortSignal.timeout(1200)});
      const setCookie=response.headers.get('set-cookie');await response.body?.cancel();
      if(response.status!==303 || !setCookie?.startsWith('dsh-auth-')){authRetry={url:snapshot.url,until:Date.now()+15_000};return null;}
      const cookie=setCookie.split(';',1)[0];
      authRetry={url:'',until:0};cookieCache={...snapshot,cookie,checked:Date.now()};return cookieCache;
    }catch{authRetry={url:snapshot.url,until:Date.now()+15_000};return null;}
  })().finally(()=>{if(authFlight===flight) authFlight=null;});
  authFlight=flight;
  return flight.promise;
}
async function status(){
  const [running,host]=await Promise.all([dshProcessRunning(),getAuthenticatedHost()]);
  return {ok:true,deviceOnline:true,appRunning:running||Boolean(host),hostReady:Boolean(host),state:host?'ready':running?'host_starting':'app_stopped',profile:'desktop',pluginVersion:host?.pluginVersion??null,
    managedUpdates:process.env.DSH_BRIDGE_MANAGED==='1',commit:process.env.DSH_BRIDGE_COMMIT||null,time:new Date().toISOString()};
}
function acceptableOrigin(req){ const origin=req.headers.origin; const safeOrigin=`https://${req.headers.host}`; if(origin!==undefined && origin!==safeOrigin) return false; if(!origin && !['GET','HEAD','OPTIONS'].includes(req.method||'GET'))return false; return true; }
function backendHeaders(req, host, websocket=false){
  const headers={};for(const [k,v] of Object.entries(req.headers)) if (SAFE_HEADERS.has(k)) headers[k]=v;
  headers.host=`127.0.0.1:${host.port}`;
  headers.cookie=host.cookie;
  // Make DSH's loopback-only Host/Origin fence evaluate the authenticated local origin.
  if(req.headers.origin) headers.origin=`http://127.0.0.1:${host.port}`;
  if(websocket){headers.connection='Upgrade';headers.upgrade='websocket';}
  return headers;
}
function html(body){return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>DSH Desktop</title><style>body{font:16px system-ui,-apple-system,sans-serif;max-width:600px;margin:80px auto;padding:22px;background:#11131b;color:#f5f5f5}a{color:#93c5fd}.panel{padding:24px;border:1px solid #363b48;border-radius:16px}</style></head><body><div class="panel">${body}</div></body></html>`}
function proxyHttp(req,res,host){
  const upstream=http.request({hostname:'127.0.0.1',port:host.port,method:req.method,path:req.url,headers:backendHeaders(req,host),timeout:60_000},upres=>{
    const headers={};for(const [key,value] of Object.entries(upres.headers)) if(!BROKEN_HEADERS.has(key))headers[key]=value;
    if (typeof headers.location==='string')headers.location=headers.location.replace(`http://127.0.0.1:${host.port}`,`https://${req.headers.host}`);
    if (req.url.startsWith('/plugins/'))headers['cache-control']='no-store';
    res.writeHead(upres.statusCode||502,headers);upres.pipe(res);
  });
  upstream.on('error',()=>{if(!res.headersSent)sendJson(res,502,{ok:false,code:'host_unreachable'});else res.destroy();});
  req.pipe(upstream);
}
function closeSocket(socket,code=502){if(!socket.destroyed){socket.end(`HTTP/1.1 ${code} ${code===403?'Forbidden':'Bad Gateway'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);}}
function proxyWebsocket(req,socket,head,host){
  const upstream=http.request({hostname:'127.0.0.1',port:host.port,method:'GET',path:req.url,headers:backendHeaders(req,host,true),timeout:20_000});
  upstream.on('upgrade',(response,backendSocket,backendHead)=>{
    const lines=['HTTP/1.1 101 Switching Protocols'];
    for(let i=0;i<response.rawHeaders.length;i+=2){let n=response.rawHeaders[i];if(n.toLowerCase()!=='set-cookie') lines.push(`${n}: ${response.rawHeaders[i+1]}`);}
    socket.write(lines.join('\r\n')+'\r\n\r\n');if(head.length)backendSocket.write(head);if(backendHead.length)socket.write(backendHead);
    socket.pipe(backendSocket).pipe(socket);
    socket.on('error',()=>backendSocket.destroy());backendSocket.on('error',()=>socket.destroy());
    socket.on('close',()=>backendSocket.destroy());backendSocket.on('close',()=>socket.destroy());
  });
  upstream.on('response',r=>{r.resume();closeSocket(socket,502);});upstream.on('error',()=>closeSocket(socket));upstream.end();
}
// The registry plugin refreshes views.json while any Web UI (Desktop window or
// phone frame) shows a conversation. Entries are TTL-filtered here again, so a
// stale file from a crashed Host can never mute pushes for longer than 45s.
async function readOpenSessions(file){
  try{
    const info=await stat(file);
    if(info.size>16384||(!IS_WIN&&(info.mode&0o077)!==0))return [];
    const raw=JSON.parse(await readFile(file,'utf8'));
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return [];
    const cutoff=Date.now()-45_000,ids=[];
    for(const [id,time] of Object.entries(raw)){
      if(typeof id!=='string'||!id||id.length>200||typeof time!=='number'||!Number.isFinite(time)||time<cutoff)continue;
      ids.push(id);
      if(ids.length>=32)break;
    }
    return ids;
  }catch{return [];}
}
const forward=portForward({registry:REGISTRY,bridgePort:Number(process.env.DSH_BRIDGE_PUBLIC_PORT||PORT),authenticControl,sendJson,closeSocket});
const server=http.createServer(async (req,res)=>{
  lastActivity=Date.now();
  const url=new URL(req.url||'/', 'http://localhost');
  try {
    if(await forward.http(req,res,url))return;
    if(url.pathname==='/bridge/health' && req.method==='GET'){
      if(!authenticControl(req))return sendJson(res,403,{ok:false,code:'forbidden'});
      return sendJson(res,200,{ok:true});
    }
    if(url.pathname==='/bridge/notifications' && req.method==='GET'){
      if(!authenticControl(req))return sendJson(res,403,{ok:false,code:'forbidden'});
      const openSessions=await readOpenSessions(join(join(REGISTRY,'..'),'views.json'));
      const file=join(join(REGISTRY,'..'),'notifications.json');
      try{
        const info=await stat(file);
        if((!IS_WIN&&(info.mode&0o077)!==0)||info.size>512000)throw new Error('invalid spool');
        const events=JSON.parse(await readFile(file,'utf8'));
        if(!Array.isArray(events)||events.some(e=>typeof e?.project!=='string'||typeof e.name!=='string')){
          throw new Error('invalid spool');
        }
        return sendJson(res,200,{ok:true,events:events.slice(-1000),openSessions});
      }catch(error){
        if(error.code==='ENOENT')return sendJson(res,200,{ok:true,events:[],openSessions});
        return sendJson(res,500,{ok:false,code:'invalid_notifications'});
      }
    }
    if(url.pathname==='/bridge/status' && req.method==='GET'){
      if(!authenticControl(req)) return sendJson(res,403,{ok:false,code:'forbidden'});
      return sendJson(res,200,await status());
    }
    if(url.pathname==='/bridge/start' && req.method==='POST'){
      if(!authenticControl(req))return sendJson(res,403,{ok:false,code:'forbidden'});
      if(!START_ALLOWED)return sendJson(res,501,{ok:false,code:'launch_unsupported_platform'});
      try{await launchApp();return sendJson(res,202,{ok:true,code:'launch_requested'});}
      catch(e){const missing=e?.code==='ENOENT';return sendJson(res,500,{ok:false,code:missing?'app_not_found':'launch_failed',detail:String(e.message).slice(0,200)});}
    }
    if(url.pathname==='/bridge/delegations' && ['GET','POST'].includes(req.method)){
      if(!authenticControl(req))return sendJson(res,403,{error:'forbidden'});
      const host=await getAuthenticatedHost();
      if(!host)return sendJson(res,503,{error:'host_not_ready'});
      if(!host.delegationKey)return sendJson(res,422,{error:'delegation_plugin_unavailable'});
      const headers=backendHeaders(req,host);
      headers['x-fairy-local-dispatch']=host.delegationKey;
      headers.origin=`http://127.0.0.1:${host.port}`;
      const query=new URLSearchParams();
      const requestId=url.searchParams.get('requestId');
      if(requestId)query.set('requestId',requestId);
      const localPath='/api/fairy-internal/delegation'+(query.size?'?'+query:'');
      const upstream=http.request({hostname:'127.0.0.1',port:host.port,method:req.method,path:localPath,headers,timeout:8_000}, upstreamResponse=>{
        if(!upstreamResponse.headers['content-type']?.startsWith('application/json')){
          upstreamResponse.resume();return sendJson(res,503,{error:'delegation_unavailable'});
        }
        res.writeHead(upstreamResponse.statusCode||502,{...NO_CACHE,'content-type':'application/json; charset=utf-8'});
        upstreamResponse.pipe(res);
      });
      upstream.on('timeout',()=>upstream.destroy());
      upstream.on('error',()=>{if(!res.headersSent)sendJson(res,503,{error:'host_unreachable'});else res.destroy();});
      req.pipe(upstream);
      return;
    }
    if(url.pathname.startsWith('/bridge/'))return sendJson(res,404,{ok:false,code:'not_found'});
    if(!authenticControl(req))return sendJson(res,403,{ok:false,code:'forbidden'});
    if(!acceptableOrigin(req))return sendJson(res,403,{ok:false,code:'origin_rejected'});
    const host=await getAuthenticatedHost();
    if(!host){
      const s=await status();
      const body=html(`<h1>${s.appRunning?'DSH Host 尚未就绪':'DSH Desktop 未运行'}</h1><p>${s.appRunning?'Desktop 已启动，但 Host 尚未完成初始化。':'请先在 Cloudflare 设备列表中启动此电脑的 Desktop。'}</p><p><a href="https://${process.env.DSH_DASHBOARD_HOST||'agent.example.com'}/">返回设备管理</a></p>`);
      res.writeHead(503,{...NO_CACHE,'content-type':'text/html; charset=utf-8'});return res.end(body);
    }
    proxyHttp(req,res,host);
  }catch{sendJson(res,500,{ok:false,code:'bridge_internal_error'});}
});
server.on('upgrade',async(req,socket,head)=>{
  lastActivity=Date.now();try{
    if(await forward.upgrade(req,socket,head))return;
    if(req.url?.startsWith('/bridge/')||!authenticControl(req)||!acceptableOrigin(req))return closeSocket(socket,403);
    const host=await getAuthenticatedHost();if(!host)return closeSocket(socket);proxyWebsocket(req,socket,head,host);
  }catch{closeSocket(socket);}
});
server.on('connection',()=>{lastActivity=Date.now();});
const sweep=idleMillis>0?setInterval(()=>{if(Date.now()-lastActivity>idleMillis)server.getConnections((e,n)=>{if(!e&&n===0)server.close(()=>process.exit(0));});},10_000):null;
// launchd socket activation can exit when idle and let the socket re-launch it; a Windows
// logon task cannot be re-activated that way, so DSH_BRIDGE_IDLE_MS=0 keeps the process resident.
sweep?.unref();
server.on('error',e=>{console.error(`bridge listener error on 127.0.0.1:${PORT}: ${e?.message||e}`);process.exit(1);});
if(process.env.DSH_BRIDGE_LAUNCHD_SOCKET==='1'){
  // launchd inetdCompatibility Wait=true: fd 0 is an already-bound listening socket.
  server.listen({fd:0},()=>console.error('bridge activated by launchd socket'));
} else {
  server.listen(PORT,'127.0.0.1',()=>{
    const port=server.address().port;
    if(process.send){
      process.on('disconnect',()=>process.exit(0));
      process.send({bridgePort:port});
    }
    console.error(`Bridge listening on 127.0.0.1:${port} (${process.platform})`);
  });
}
