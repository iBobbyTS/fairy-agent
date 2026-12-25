import {nasPath} from './nas-path.ts';
import {nasRequestHeaders} from './portal-upstreams.ts';

export const serviceWorker=String.raw`
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('push',event=>{
  let data;try{data=event.data.json();}catch{data={};}
  const n=data.notification||data;
  const fallback=/^zh(?:-|$)/i.test(self.navigator.language)?'有新的任务通知':'New task notification';
  event.waitUntil(self.registration.showNotification(n.title||'Fairy',{body:n.body||fallback,tag:n.tag,data:{url:n.navigate||data.url||'/#code'}}));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  const url=new URL(event.notification.data?.url||'/#code',self.location.origin);
  if(url.origin!==self.location.origin)return;
  event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(async clients=>{
    const client=clients.find(c=>new URL(c.url).pathname==='/');
    if(client){await client.navigate(url.href);return client.focus();}
    return self.clients.openWindow(url.href);
  }));
});`;

// Only a controlled Portal window can request a private route. Ask on each request so SW
// restarts, concurrent tabs and mode changes don't require persisting credentials or policy.
export function portalWorker(origins: string[]) {
  if (!origins.length) return serviceWorker;
  return serviceWorker + String.raw`
const destinations = ${JSON.stringify(origins)};
self.addEventListener('message', event => {
  if (event.data === 'fairy:nas-ready') event.ports[0]?.postMessage(destinations);
});
async function relay(event, url) {
  const request = event.request;
  const client = await self.clients.get(event.clientId);
  if (!client || client.type !== 'window' || new URL(client.url).pathname !== '/') return fetch(request);
  const {port1, port2} = new MessageChannel();
  const destination = await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(null), 30000);
    port1.onmessage = e => { clearTimeout(timeout); resolve(e.data); };
    client.postMessage('fairy:nas-route', [port2]);
  });
  port1.close();
  if (destination === 'cloud') return fetch(request);
  if (!destinations.includes(destination)) return Response.error();
  const headers = new Headers();
  for (const name of ${JSON.stringify(nasRequestHeaders)}) {
    if (request.headers.has(name)) headers.set(name,request.headers.get(name));
  }
  // Keep a known Content-Length for the NAS upload validators, even over HTTP/1.1.
  const body = request.body ? await request.blob() : undefined;
  const failed = () => client.postMessage({type:'fairy:nas-reset',destination});
  try {
    const response = await fetch(destination + url.pathname + url.search, {
      method:request.method, headers, body, signal:request.signal, credentials:'include',
      mode:'cors', redirect:'error', cache:'no-store', referrerPolicy:'no-referrer',
    });
    if (response.status === 401) failed();
    const out = new Headers(response.headers);
    out.set('cross-origin-resource-policy','same-origin');
    out.set('x-content-type-options','nosniff');
    return new Response(response.body, {status:response.status,statusText:response.statusText,headers:out});
  } catch (error) {
    if (!request.signal.aborted) failed();
    throw error; // Never replay a business request, especially a write.
  }
}
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (!event.clientId || request.mode === 'navigate' || url.origin !== self.location.origin || !${nasPath}.test(url.pathname)) return;
  const origin = request.headers.get('origin');
  if (origin && origin !== self.location.origin) return;
  event.respondWith(relay(event,url));
});`;
}
