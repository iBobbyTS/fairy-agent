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
