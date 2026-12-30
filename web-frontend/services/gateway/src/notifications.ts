import {generateVAPIDKeys,generateRequestDetails} from 'web-push';
import type {PushSubscription, VapidKeys} from 'web-push';
import type {WorkerEnv} from './types.ts';
import {completionUrl} from './session-deep-link.ts';

const MESSAGES = {
  'zh-CN': {
    kinds: {completed:'任务完成', question:'需要回答问题', approval:'需要权限审批', failed:'任务失败'},
    bodies: {completed:'Agent 已完成当前任务', question:'Agent 正在等待你的回答', approval:'Agent 正在等待你的权限审批', failed:'请打开 DSH 查看失败详情'},
    testTitle:'Fairy 通知已启用',
    testBody:'手机后台通知测试',
  },
  en: {
    kinds: {completed:'Task completed', question:'Answer needed', approval:'Approval needed', failed:'Task failed'},
    bodies: {completed:'Agent finished the current task', question:'Agent is waiting for your answer', approval:'Agent is waiting for your approval', failed:'Open DSH for error details'},
    testTitle:'Fairy notifications enabled',
    testBody:'Background notification test',
  },
};
type Language = keyof typeof MESSAGES;
type NotificationKind = keyof typeof MESSAGES.en.kinds;

interface Notice {
  id: string;
  kind: NotificationKind;
  sessionId: string;
  time: number;
  project: string;
  name: string;
}

interface Subscriber {
  subscription: PushSubscription;
  since: number;
  language?: Language;
}

interface DeliveryJob {
  subKey: string;
  deviceId: string;
  label: string;
  project: string;
  name: string;
  event: Notice;
  attempts: number;
}

interface PushMessage {
  title: string;
  body: string;
  tag: string;
  url: string;
}

const DAY=86400000;
type PollOutcome = 'active' | 'idle' | 'failed';
interface PollState {delay: number; outcome: PollOutcome}
const maxIdleDelay = 15_000;
const maxFailureDelay = 120_000;
const response=(data: unknown,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
export function validSubscription(value: unknown): value is PushSubscription {
  if (!value || typeof value !== 'object') return false;
  const sub = value as Partial<PushSubscription>;
  try{
    if (typeof sub.endpoint !== 'string') return false;
    const u=new URL(sub.endpoint);
    if(u.protocol!=='https:'||u.port||u.username||u.password||u.hash)return false;
    if(!['web.push.apple.com','fcm.googleapis.com','updates.push.services.mozilla.com'].includes(u.hostname)&&!u.hostname.endsWith('.push.apple.com'))return false;
    return typeof sub.keys?.p256dh==='string'&&/^[\w-]{87}$/.test(sub.keys.p256dh)&&typeof sub.keys.auth==='string'&&/^[\w-]{22}$/.test(sub.keys.auth)&&sub.endpoint.length<2048;
  }catch{return false;}
}
const digest=async (value: string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
async function removeKeys(store: DurableObjectStorage, keys: string[]){for(let i=0;i<keys.length;i+=128)await store.delete(keys.slice(i,i+128));}

// One private durable mailbox for this personal console. Alarms keep working
// after the phone closes. Device credentials stay inside Worker bindings.
export class Notifications {
  private readonly state: DurableObjectState;
  private readonly env: WorkerEnv;
  constructor(state: DurableObjectState, env: WorkerEnv) {
    this.state = state;
    this.env = env;
  }
  async keys(){
    return this.state.storage.transaction(async tx=>{
      let keys=await tx.get<VapidKeys>('vapid');
      if(!keys){keys=generateVAPIDKeys();await tx.put('vapid',keys);}
      return keys;
    });
  }
  async fetch(request: Request){
    const path=new URL(request.url).pathname;
    const store=this.state.storage;
    if(path==='/key')return response({publicKey:(await this.keys()).publicKey});
    const body=await request.json<{subscription?: unknown; language?: unknown}>().catch(()=>null);
    if(!body || !validSubscription(body.subscription))return response({error:'invalid_subscription'},400);
    const language=body.language;
    if(language!==undefined && language!=='en' && language!=='zh-CN')return response({error:'invalid_language'},400);
    const sub=body.subscription,id=await digest(sub.endpoint),key='sub:'+id;
    if(path==='/subscribe'){
      const existing=await store.get<Subscriber>(key),all=await store.list({prefix:'sub:'});
      if(!existing&&all.size>=8)return response({error:'subscription_limit'},409);
      await store.put(key,{subscription:sub,since:existing?.since||Date.now(),language:language??existing?.language??'zh-CN'});
      if(!existing || await store.getAlarm()===null)await store.setAlarm(Date.now()+1000);
      return response({ok:true});
    }
    if(path==='/unsubscribe'){
      await store.delete(key);
      const jobs=await store.list({prefix:'job:'+id+':'});await removeKeys(store,[...jobs.keys()]);
      await this.scheduleNext();
      return response({ok:true});
    }
    if(path==='/language'){
      if(!language)return response({error:'invalid_language'},400);
      return store.transaction(async tx=>{
        const existing=await tx.get<Subscriber>(key);
        if(!existing)return response({error:'not_subscribed'},404);
        if(existing.language!==language)await tx.put(key,{...existing,language});
        return response({ok:true});
      });
    }
    if(path==='/test'){
      const existing=await store.get<Subscriber>(key);
      if(!existing)return response({error:'not_subscribed'},404);
      const messages=MESSAGES[language??existing.language??'zh-CN'];
      try{const r=await this.send(sub,{title:messages.testTitle,body:messages.testBody,tag:'dsh-test',url:'/#code'});return response({ok:r.ok},r.ok?200:502);}
      catch{return response({error:'push_failed'},502);}
    }
    return response({error:'not_found'},404);
  }
  async send(sub: PushSubscription, data: PushMessage){
    try{
      const keys=await this.keys();
      // Declarative payload also survives WebKit evicting the service worker.
      const payload=JSON.stringify({web_push:8030,notification:{title:data.title,body:data.body,tag:data.tag,navigate:'https://'+this.env.APP_HOST+data.url},...data});
      const details=generateRequestDetails(sub,payload,{TTL:3600,urgency:'high',vapidDetails:{subject:'https://'+this.env.APP_HOST,publicKey:keys.publicKey,privateKey:keys.privateKey}});
      // Cloudflare edge fetch rejects redirect:'error'. Manual keeps credentials
      // on the original push endpoint; a redirect is a failed delivery, not followed.
      const result=await fetch(details.endpoint,{method:details.method,headers:details.headers,body:details.body,redirect:'manual',signal:AbortSignal.timeout(10000)});
      let reason;
      if(!result.ok){
        const error=await result.clone().json<{reason?: unknown}>().catch(()=>null);
        if(typeof error?.reason==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(error.reason))reason=error.reason;
      }
      console.log('notification_push_result',{provider:new URL(sub.endpoint).hostname.endsWith('.apple.com')?'apple':'other',status:result.status,...reason?{reason}:{}});
      return result;
    }catch(error){
      console.warn('notification_push_exception',{name:error instanceof Error ? error.name : undefined,message:String(error instanceof Error ? error.message : '').replace(/https?:\/\/\S+/g,'[url]').slice(0,160)});
      throw error;
    }
  }
  // A partial device outage must not slow down the devices that still answer. Persist the
  // delay alongside the alarm so idle eviction cannot restart a failing mailbox at full speed.
  private async scheduleNext(outcome?: PollOutcome) {
    await this.state.storage.transaction(async tx => {
      if (!(await tx.list({prefix: 'sub:', limit: 1})).size) {
        await tx.delete('poll');
        await tx.deleteAlarm();
        return;
      }
      if (!outcome) return;
      const previous = await tx.get<PollState>('poll');
      const delay = outcome === 'failed'
        ? previous?.outcome === 'failed' ? Math.min(maxFailureDelay, previous.delay * 2) : maxIdleDelay
        : outcome === 'active' ? 3_000 : Math.min(maxIdleDelay, (previous?.delay ?? 3_000) * 2);
      if (previous?.delay !== delay || previous.outcome !== outcome) await tx.put('poll', {outcome, delay});
      await tx.setAlarm(Date.now() + delay);
    });
  }
  async alarm(){
    const store=this.state.storage;
    let outcome: PollOutcome = 'failed';
    let active = false, deliveryFailed = false;
    try{
      const subs=await store.list<Subscriber>({prefix:'sub:'});
      if(!subs.size)return;
      const seen=await store.list<number>({prefix:'seen:'});
      // Sessions some Web UI (Desktop window or phone frame) currently shows,
      // per device; only devices whose poll answered are known. A completion
      // for an on-screen session is already visible to the user, so it never
      // becomes a push; other kinds and other sessions are unaffected.
      const onScreen=new Map<string, Set<string>>();
      const devices=[['mac1','Mac 1','MAC1','BRIDGE_KEY_MAC1'],['pc1','PC 1','PC1','BRIDGE_KEY_PC1']] as const;
      for(const [deviceId,label,binding,secret] of devices){
        const bridge=this.env[binding], key=this.env[secret];
        if(!bridge||!key)continue;
        try{
          const result=await bridge.fetch('http://127.0.0.1:39391/bridge/notifications',{headers:{'x-dsh-bridge-key':key},signal:AbortSignal.timeout(4000)});
          if(!result.ok)continue;
          const data=await result.json<{ok: boolean; events: Notice[]; openSessions: string[]}>();
          if(data.ok!==true||!Array.isArray(data.events)||!Array.isArray(data.openSessions)||
              !data.openSessions.every(id=>typeof id==='string'&&id.length>0&&id.length<=200))continue;
          const open=new Set(data.openSessions.slice(0,32));
          onScreen.set(deviceId,open);
          for(const event of data.events.slice(-1000)){
            if(!event||typeof event.project!=='string'||typeof event.name!=='string')continue;
            if(!Object.hasOwn(MESSAGES.en.kinds,event.kind)||typeof event.id!=='string'||event.id.length>200||typeof event.sessionId!=='string'||event.sessionId.length>200||!Number.isFinite(event.time)||event.time<Date.now()-DAY||event.time>Date.now()+60000)continue;
            const eventKey='seen:'+deviceId+':'+event.id;
            if(seen.has(eventKey))continue;
            active=true;
            const watched=event.kind==='completed'&&open.has(event.sessionId);
            const project=event.project.trim().slice(0,100);
            const name=event.name.trim().slice(0,200);
            await store.transaction(async tx=>{
              if(await tx.get(eventKey))return;
              if(!watched)for(const [subKey,sub] of subs){
                if(event.time<sub.since)continue;
                const job={subKey,deviceId,label,project,name,event,attempts:0};
                await tx.put('job:'+subKey.slice(4)+':'+deviceId+':'+event.id,job);
              }
              await tx.put(eventKey,Date.now());
            });
          }
        }catch{console.warn('Notification device poll unavailable:',deviceId);}
      }
      const jobs=await store.list<DeliveryJob>({prefix:'job:',limit:32});
      for(const [key,job] of jobs){
        if(typeof job.project!=='string'||typeof job.name!=='string')continue;
        const sub=await store.get<Subscriber>(job.subKey);
        if(!sub||job.event.time<Date.now()-3600000){await store.delete(key);continue;}
        if(job.event.kind==='completed'&&onScreen.get(job.deviceId)?.has(job.event.sessionId)){await store.delete(key);continue;}
        try{
          // Empty folder and session names use fixed, localized text.
          const messages=MESSAGES[sub.language??'zh-CN'];
          const kind=messages.kinds[job.event.kind];
          const title=job.project?job.label+' · '+job.project:job.label+' · '+kind;
          const body=job.name?job.name+' · '+kind:messages.bodies[job.event.kind];
          const url=job.event.kind==='completed'?completionUrl(job.deviceId,job.event.sessionId):'/#code/'+job.deviceId;
          const r=await this.send(sub.subscription,{title,body,tag:job.deviceId+':'+job.event.id,url});
          await r.body?.cancel();
          if(r.ok){active=true;await store.delete(key);continue;}
          if([404,410].includes(r.status)){await store.delete(job.subKey);await store.delete(key);continue;}
        }catch{console.warn('Notification push temporarily unavailable');}
        deliveryFailed=true;
        job.attempts++;await store.put(key,job);
      }
      const expired=[...seen].filter(([,time])=>time<Date.now()-DAY).map(([key])=>key);
      await removeKeys(store,expired);
      if(onScreen.size && !deliveryFailed)outcome=active?'active':'idle';
    }finally{
      await this.scheduleNext(outcome);
    }
  }
}
