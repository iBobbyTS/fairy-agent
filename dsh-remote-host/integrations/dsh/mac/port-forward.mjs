import http from 'node:http';
import https from 'node:https';
import {readFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';

const prefix='/bridge/port-forward';
const hopHeaders=['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];
const privateHeaders=['x-dsh-bridge-key','cf-access-jwt-assertion','cf-access-authenticated-user-email','cf-access-client-id','cf-access-client-secret','forwarded','x-forwarded-host','x-forwarded-proto','x-forwarded-port','x-forwarded-for'];

function headersFor(source){
  const headers={...source};
  const connection=String(headers.connection||'').toLowerCase().split(',').map(value=>value.trim());
  for(const key of [...hopHeaders,...connection,...privateHeaders])delete headers[key];
  return headers;
}

export function portForward({registry,bridgePort,authenticControl,sendJson,closeSocket}){
  const config=join(dirname(registry),'port-forward.json');
  async function services(){
    let entries;
    try{entries=JSON.parse((await readFile(config,'utf8')).replace(/^\uFEFF/,''));}
    catch(error){if(error.code==='ENOENT')return [];throw error;}
    if(!Array.isArray(entries)||entries.length>64)throw Error('Invalid port-forward configuration');
    const ports=new Set();
    return entries.map(({title,port,protocol})=>{
      if(typeof title!=='string'||!title.trim()||
         title.length>120||!Number.isInteger(port)||port<1||port>65535||port===bridgePort||ports.has(port)||
         !['http','https'].includes(protocol))throw Error('Invalid port-forward service');
      ports.add(port);
      return {title:title.trim(),port,protocol};
    });
  }
  async function target(url){
    const match=/^\/bridge\/port-forward\/([1-9][0-9]{0,4})(\/.*)$/.exec(url.pathname);
    if(!match)return null;
    const entry=(await services()).find(service=>service.port===Number(match[1]));
    return entry&&{...entry,path:match[2]+url.search};
  }
  function request(req,entry,upgrade=false){
    const transport=entry.protocol==='https'?https:http;
    const headers=headersFor(req.headers);
    headers.host='127.0.0.1:'+entry.port;
    if(headers.origin)headers.origin=entry.protocol+'://'+headers.host;
    if(upgrade){headers.connection='Upgrade';headers.upgrade='websocket';}
    return transport.request({hostname:'127.0.0.1',port:entry.port,path:entry.path,method:req.method,headers});
  }
  function offline(res){
    if(res.headersSent){res.destroy();return;}
    res.writeHead(502,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});
    res.end('The local service is unavailable. Check that it is running and retry.');
  }
  return {
    async http(req,res,url){
      if(url.pathname!==prefix&&!url.pathname.startsWith(prefix+'/'))return false;
      if(!authenticControl(req)){sendJson(res,403,{code:'forbidden'});return true;}
      if(url.pathname===prefix&&req.method==='GET'){
        sendJson(res,200,await services());return true;
      }
      const entry=await target(url);
      if(!entry){sendJson(res,404,{code:'not_found'});return true;}
      const upstream=request(req,entry);
      upstream.on('response',response=>{
        const headers=headersFor(response.headers);
        if(headers.location&&/^(https?:)?\/\//i.test(headers.location)){
          try{
            const location=new URL(headers.location,entry.protocol+'://127.0.0.1');
            const port=Number(location.port||(location.protocol==='https:'?443:80));
            if(['127.0.0.1','localhost','[::1]'].includes(location.hostname)&&port===entry.port&&location.protocol===entry.protocol+':'){
              headers.location=location.pathname+location.search+location.hash;
            }
          }catch{/* Keep the original redirect if the service supplied an invalid URL. */}
        }
        res.writeHead(response.statusCode,headers);
        response.on('error',()=>res.destroy());
        response.pipe(res);
      });
      upstream.on('error',()=>offline(res));
      const connectTimeout=setTimeout(()=>upstream.destroy(),10000);
      upstream.on('response',()=>clearTimeout(connectTimeout));
      upstream.on('close',()=>clearTimeout(connectTimeout));
      res.on('close',()=>upstream.destroy());
      req.pipe(upstream);
      return true;
    },
    async upgrade(req,socket,head){
      const url=new URL(req.url,'http://localhost');
      if(!url.pathname.startsWith(prefix+'/'))return false;
      if(!authenticControl(req)||req.headers.upgrade?.toLowerCase()!=='websocket'){
        closeSocket(socket,403);return true;
      }
      const entry=await target(url);
      if(!entry){closeSocket(socket,403);return true;}
      const upstream=request(req,entry,true);
      const handshakeTimeout=setTimeout(()=>upstream.destroy(),10000);
      upstream.on('close',()=>clearTimeout(handshakeTimeout));
      socket.on('error',()=>upstream.destroy());
      socket.on('close',()=>upstream.destroy());
      upstream.on('upgrade',(response,backend,backendHead)=>{
        clearTimeout(handshakeTimeout);
        const headers=headersFor(response.headers);
        delete headers['set-cookie'];
        headers.connection='Upgrade';
        headers.upgrade='websocket';
        socket.write(['HTTP/1.1 101 Switching Protocols',...Object.entries(headers).map(([key,value])=>key+': '+value),'',''].join('\r\n'));
        if(head.length)backend.write(head);
        if(backendHead.length)socket.write(backendHead);
        backend.on('error',()=>socket.destroy());
        backend.on('close',()=>socket.destroy());
        socket.on('close',()=>backend.destroy());
        socket.pipe(backend).pipe(socket);
      });
      upstream.on('response',response=>{response.resume();closeSocket(socket);});
      upstream.on('error',()=>closeSocket(socket));
      upstream.end();
      return true;
    }
  };
}
